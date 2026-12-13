import {
  FlyMyAIError,
  FlyMyAISSEParseError,
  FlyMyAIStreamError,
  FlyMyAIStreamInterrupted,
  FlyMyAITimeoutError,
  MAX_RETRY_AFTER_MS,
  createErrorFromResponse,
  parseRetryAfterHeaders,
  parseShouldRetryHeader,
  redactSecrets,
} from "./errors.js";
import { generateIdempotencyKey, validateTimeoutMs } from "./http.js";
import { parseJsonSseStream } from "./sse.js";
import type {
  AsyncPredictionOptions,
  AsyncPredictionResult,
  FlyMyAIClientOptions,
  OpenAPISchemaResponse,
  PredictionResult,
} from "./types.js";

const DEFAULT_PREDICT_BASE_URL = "https://api.flymy.ai/api/v1";
const FINAL_CONFLICT_CODES = new Set(["idempotency_key_reused", "tool_outcome_unknown"]);

function normalizePredictBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    throw new FlyMyAIError("Invalid FlyMy.AI predictBaseUrl: must start with http:// or https://");
  }
  return trimmed;
}

function parseModelSlug(model: string): [string, string] {
  const parts = model.split("/");
  const owner = parts[0]?.trim() ?? "";
  const modelName = parts[1]?.trim() ?? "";
  if (
    parts.length !== 2 ||
    owner.length === 0 ||
    modelName.length === 0 ||
    owner === "." ||
    owner === ".." ||
    modelName === "." ||
    modelName === ".." ||
    owner.includes("\\") ||
    modelName.includes("\\")
  ) {
    throw new FlyMyAIError('Model must be in the format "user/modelName".');
  }
  return [encodeURIComponent(owner), encodeURIComponent(modelName)];
}

function isErrorEvent(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const rec = data as Record<string, unknown>;
  const status =
    typeof rec["status"] === "number"
      ? rec["status"]
      : typeof rec["status_code"] === "number"
        ? rec["status_code"]
        : 200;
  return status >= 400 || rec["details"] != null;
}

function shouldRetryPredictionStatus(status: number, headers: Headers, body: string): boolean {
  const headerDecision = parseShouldRetryHeader(headers.get("x-should-retry"));
  if (headerDecision !== undefined) {
    return headerDecision;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      if (rec["retry_safe"] === false) {
        return false;
      }
      if (typeof rec["code"] === "string" && FINAL_CONFLICT_CODES.has(rec["code"])) {
        return false;
      }
    }
  } catch {
    // Non-JSON response body.
  }
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FlyMyAIError("Request aborted", { cause: signal.reason }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new FlyMyAIError("Request aborted", { cause: signal?.reason }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildFormData(payload: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) {
      continue;
    }
    if (value instanceof Blob) {
      form.append(key, value);
    } else {
      form.append(key, String(value));
    }
  }
  return form;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ManagedResponse {
  response: Response;
  signal: AbortSignal;
  isIdleTimedOut: () => boolean;
  touchStreamActivity: () => void;
  pauseIdleTimer: () => void;
  cleanup: () => void;
}

/**
 * Model inference / predictions API (sync SSE, streaming SSE, async submit/poll, OpenAPI schema).
 * Retries only before 2xx response headers arrive; once a 2xx response starts, a dropped or
 * truncated stream is never automatically re-dispatched.
 */
export class PredictionsResource {
  readonly baseUrl: string;
  #apiKey: string;
  #fetchImpl: typeof globalThis.fetch;
  #maxRetries: number;
  #retryBaseDelayMs: number;
  #retryMaxDelayMs: number;
  #headersTimeoutMs: number;
  #streamIdleTimeoutMs: number | undefined;

  constructor(options: FlyMyAIClientOptions, defaultGatewayBaseUrl: string) {
    this.#apiKey = options.apiKey.trim();
    this.baseUrl = normalizePredictBaseUrl(
      options.predictBaseUrl ?? `${defaultGatewayBaseUrl.replace(/\/+$/, "")}/api/v1`,
    );
    const fetchCandidate = options.fetch ?? globalThis.fetch;
    if (typeof fetchCandidate !== "function") {
      throw new FlyMyAIError("No global fetch implementation found. Pass `fetch` in client options.");
    }
    this.#fetchImpl = fetchCandidate;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 500);
    this.#retryMaxDelayMs = Math.max(this.#retryBaseDelayMs, options.retryMaxDelayMs ?? 8_000);
    this.#headersTimeoutMs = validateTimeoutMs(options.predictTimeoutMs, 600_000, "predictTimeoutMs");
    this.#streamIdleTimeoutMs =
      options.predictStreamIdleTimeoutMs !== undefined
        ? validateTimeoutMs(
            options.predictStreamIdleTimeoutMs,
            600_000,
            "predictStreamIdleTimeoutMs",
          )
        : undefined;
  }

  private retryDelayMs(retriesDone: number, headers?: Headers): number {
    const serverWait = headers ? parseRetryAfterHeaders(headers) : undefined;
    if (serverWait !== undefined && serverWait > 0 && serverWait <= MAX_RETRY_AFTER_MS) {
      return serverWait;
    }
    const backoff = Math.min(
      this.#retryBaseDelayMs * Math.pow(2, Math.max(retriesDone, 0)),
      this.#retryMaxDelayMs,
    );
    return backoff * (1 - 0.25 * Math.random());
  }

  private headers(accept: string, extra: Record<string, string> = {}): Headers {
    return new Headers({
      "x-api-key": this.#apiKey,
      accept,
      ...extra,
    });
  }

  private async send(
    url: string,
    init: RequestInit,
    opts: {
      signal?: AbortSignal | undefined;
      accept?: ((status: number) => boolean) | undefined;
      maxRetries?: number | undefined;
      idempotencyKey?: string | undefined;
      streamIdle?: boolean | undefined;
    } = {},
  ): Promise<ManagedResponse> {
    const maxRetries = opts.maxRetries ?? this.#maxRetries;
    const accept = opts.accept ?? ((status: number) => status >= 200 && status < 300);

    for (let attempt = 0; ; attempt += 1) {
      if (opts.signal?.aborted) {
        throw new FlyMyAIError("Request aborted", {
          idempotencyKey: opts.idempotencyKey,
          cause: opts.signal.reason,
        });
      }
      const controller = new AbortController();
      let headersTimedOut = false;
      let idleTimedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = (): void => {
        controller.abort(opts.signal?.reason ?? new FlyMyAIError("Request aborted"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const headersTimer = setTimeout(() => {
        headersTimedOut = true;
        controller.abort(
          new FlyMyAITimeoutError(
            `Prediction headers timed out after ${this.#headersTimeoutMs} ms`,
            { idempotencyKey: opts.idempotencyKey },
          ),
        );
      }, this.#headersTimeoutMs);

      const clearIdleTimer = (): void => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };

      const touchStreamActivity = (): void => {
        clearIdleTimer();
        if (this.#streamIdleTimeoutMs !== undefined) {
          const idleMs = this.#streamIdleTimeoutMs;
          idleTimer = setTimeout(() => {
            idleTimedOut = true;
            controller.abort(
              new FlyMyAITimeoutError(
                `Prediction stream became idle for ${idleMs} ms`,
                { idempotencyKey: opts.idempotencyKey, shouldRetry: false },
              ),
            );
          }, idleMs);
        }
      };

      let bodyTimer: ReturnType<typeof setTimeout> | undefined;
      const clearBodyTimer = (): void => {
        if (bodyTimer !== undefined) {
          clearTimeout(bodyTimer);
          bodyTimer = undefined;
        }
      };

      const cleanup = (): void => {
        clearTimeout(headersTimer);
        clearIdleTimer();
        clearBodyTimer();
        opts.signal?.removeEventListener("abort", onAbort);
      };

      let response: Response;
      try {
        response = await this.#fetchImpl(url, {
          ...init,
          redirect: "error",
          signal: controller.signal,
        });
      } catch (error) {
        cleanup();
        if (opts.signal?.aborted) {
          throw new FlyMyAIError("Request aborted", {
            idempotencyKey: opts.idempotencyKey,
            cause: opts.signal.reason,
          });
        }
        if (attempt < maxRetries) {
          await sleepAbortable(this.retryDelayMs(attempt), opts.signal);
          continue;
        }
        if (headersTimedOut) {
          throw new FlyMyAITimeoutError(
            `Prediction headers timed out after ${this.#headersTimeoutMs} ms`,
            { idempotencyKey: opts.idempotencyKey, cause: error },
          );
        }
        throw new FlyMyAIError(
          `Request failed after ${attempt + 1} attempt(s): ${redactSecrets(errorMessage(error), this.#apiKey)}`,
          { idempotencyKey: opts.idempotencyKey, cause: error },
        );
      }

      if (accept(response.status)) {
        // Headers arrived: stop headers timer so long/queued predictions are never cut,
        // keep caller AbortSignal attached until cleanup().
        // For SSE streams, optionally arm the per-chunk idle timer; for short JSON endpoints
        // (asyncPredict/checkAsyncResult/openApiSchema), bound the body read by predictTimeoutMs
        // instead of the SSE idle timer.
        clearTimeout(headersTimer);
        if (opts.streamIdle) {
          touchStreamActivity();
        } else {
          bodyTimer = setTimeout(() => {
            controller.abort(
              new FlyMyAITimeoutError(
                `Prediction response body timed out after ${this.#headersTimeoutMs} ms`,
                { idempotencyKey: opts.idempotencyKey, shouldRetry: false },
              ),
            );
          }, this.#headersTimeoutMs);
        }
        return {
          response,
          signal: controller.signal,
          isIdleTimedOut: () => idleTimedOut,
          touchStreamActivity,
          pauseIdleTimer: clearIdleTimer,
          cleanup,
        };
      }

      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch {
        bodyText = "";
      } finally {
        cleanup();
      }

      if (attempt < maxRetries && shouldRetryPredictionStatus(response.status, response.headers, bodyText)) {
        await sleepAbortable(this.retryDelayMs(attempt, response.headers), opts.signal);
        continue;
      }

      let parsedBody: unknown = bodyText;
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {
        // Keep raw body text.
      }
      throw createErrorFromResponse(response.status, parsedBody, response.headers, this.#apiKey, {
        idempotencyKey: opts.idempotencyKey,
      });
    }
  }

  /**
   * Run a synchronous prediction and return the final SSE event payload.
   * Retries happen only before 2xx response headers arrive; once the gateway
   * accepts the request (HTTP 2xx), it is never resent automatically.
   */
  async predict<T = PredictionResult>(
    payload: Record<string, unknown>,
    model: string,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<T> {
    const [user, modelName] = parseModelSlug(model);
    const url = `${this.baseUrl}/${user}/${modelName}/predict`;

    const managed = await this.send(
      url,
      {
        method: "POST",
        headers: this.headers("application/json"),
        body: buildFormData(payload),
      },
      { signal: options?.signal, streamIdle: true },
    );

    const events: unknown[] = [];
    try {
      for await (const event of parseJsonSseStream(
        managed.response,
        managed.signal,
        managed.touchStreamActivity,
        { pause: managed.pauseIdleTimer, resume: managed.touchStreamActivity },
      )) {
        if (isErrorEvent(event)) {
          throw new FlyMyAIStreamError(`Stream error: ${redactSecrets(JSON.stringify(event), this.#apiKey)}`, {
            eventsReceived: events.length + 1,
            data: event,
          });
        }
        events.push(event);
      }
    } catch (error) {
      if (
        error instanceof FlyMyAIStreamError ||
        error instanceof FlyMyAISSEParseError ||
        error instanceof FlyMyAITimeoutError
      ) {
        throw error;
      }
      if (managed.isIdleTimedOut()) {
        throw new FlyMyAITimeoutError(
          `Prediction stream became idle for ${this.#streamIdleTimeoutMs ?? 0} ms`,
          { shouldRetry: false, cause: error },
        );
      }
      if (options?.signal?.aborted) {
        throw new FlyMyAIError("Request aborted", { cause: options.signal.reason });
      }
      throw new FlyMyAIStreamInterrupted(
        `Prediction stream broke after ${events.length} event(s): ${redactSecrets(errorMessage(error), this.#apiKey)}. ` +
          "It is not sent again automatically.",
        { eventsReceived: events.length, cause: error },
      );
    } finally {
      managed.cleanup();
    }

    if (events.length > 0) {
      return events[events.length - 1] as T;
    }
    throw new FlyMyAIStreamInterrupted(
      "No valid data events found in response. It is not sent again automatically.",
      { eventsReceived: 0 },
    );
  }

  /**
   * Stream prediction SSE events. Retries happen only before 2xx response headers arrive;
   * once HTTP 2xx is accepted, a broken or empty stream throws FlyMyAIStreamInterrupted
   * and an in-band error event throws FlyMyAIStreamError.
   */
  async *stream<T = PredictionResult>(
    payload: Record<string, unknown>,
    model: string,
    options?: { signal?: AbortSignal | undefined },
  ): AsyncGenerator<T> {
    const [user, modelName] = parseModelSlug(model);
    const url = `${this.baseUrl}/${user}/${modelName}/predict/stream/`;
    let received = 0;

    const managed = await this.send(
      url,
      {
        method: "POST",
        headers: this.headers("text/event-stream"),
        body: buildFormData(payload),
      },
      { signal: options?.signal, streamIdle: true },
    );

    try {
      for await (const event of parseJsonSseStream(
        managed.response,
        managed.signal,
        managed.touchStreamActivity,
        { pause: managed.pauseIdleTimer, resume: managed.touchStreamActivity },
      )) {
        received += 1;
        if (isErrorEvent(event)) {
          throw new FlyMyAIStreamError(`Stream error: ${redactSecrets(JSON.stringify(event), this.#apiKey)}`, {
            eventsReceived: received,
            data: event,
          });
        }
        yield event as T;
      }
    } catch (error) {
      if (
        error instanceof FlyMyAIStreamError ||
        error instanceof FlyMyAISSEParseError ||
        error instanceof FlyMyAITimeoutError
      ) {
        throw error;
      }
      if (managed.isIdleTimedOut()) {
        throw new FlyMyAITimeoutError(
          `Prediction stream became idle for ${this.#streamIdleTimeoutMs ?? 0} ms`,
          { shouldRetry: false, cause: error },
        );
      }
      if (options?.signal?.aborted) {
        throw new FlyMyAIError("Request aborted", { cause: options.signal.reason });
      }
      throw new FlyMyAIStreamInterrupted(
        `The stream broke after ${received} event(s): ${redactSecrets(errorMessage(error), this.#apiKey)}. ` +
          "It is not sent again automatically.",
        { eventsReceived: received, cause: error },
      );
    } finally {
      managed.cleanup();
    }
  }

  /**
   * Submit an asynchronous prediction job with one stable Idempotency-Key reused across retries.
   */
  async asyncPredict(
    payload: Record<string, unknown>,
    model: string,
    options?: { idempotencyKey?: string | undefined; signal?: AbortSignal | undefined },
  ): Promise<string> {
    const [user, modelName] = parseModelSlug(model);
    const idempotencyKey = options?.idempotencyKey?.trim() || generateIdempotencyKey("flymyai-js");
    const managed = await this.send(
      `${this.baseUrl}/${user}/${modelName}/predict/async/`,
      {
        method: "POST",
        headers: this.headers("application/json", { "Idempotency-Key": idempotencyKey }),
        body: buildFormData(payload),
      },
      {
        signal: options?.signal,
        idempotencyKey,
        accept: (status) => status === 200 || status === 202,
      },
    );
    try {
      const data = (await managed.response.json()) as Record<string, unknown>;
      if (typeof data["prediction_id"] !== "string" || data["prediction_id"].length === 0) {
        throw new FlyMyAIError("Missing prediction_id in response.", { idempotencyKey });
      }
      return data["prediction_id"];
    } finally {
      managed.cleanup();
    }
  }

  /**
   * Check the status of an async prediction (HTTP 425 maps to `{ status: "pending" }`).
   */
  async checkAsyncResult<T = AsyncPredictionResult>(
    model: string,
    predictionId: string,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<T | { status: "pending" }> {
    const [user, modelName] = parseModelSlug(model);
    const url = new URL(`${this.baseUrl}/${user}/${modelName}/predict/async/result/`);
    url.searchParams.set("request_id", predictionId);

    const managed = await this.send(
      url.toString(),
      {
        method: "GET",
        headers: this.headers("application/json"),
      },
      {
        signal: options?.signal,
        accept: (status) => status === 425 || (status >= 200 && status < 300),
      },
    );
    try {
      if (managed.response.status === 425) {
        return { status: "pending" };
      }
      return (await managed.response.json()) as T;
    } finally {
      managed.cleanup();
    }
  }

  /**
   * Submit an async prediction and poll until completion or failure.
   */
  async predictAsync<T = AsyncPredictionResult>(
    payload: Record<string, unknown>,
    model: string,
    options: AsyncPredictionOptions = {},
  ): Promise<T> {
    const intervalMs = Math.max(10, options.intervalMs ?? 5_000);
    const predictionId = await this.asyncPredict(payload, model, {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });

    while (true) {
      if (options.signal?.aborted) {
        throw new FlyMyAIError("Request aborted", { cause: options.signal.reason });
      }
      const result = await this.checkAsyncResult<AsyncPredictionResult>(model, predictionId, {
        signal: options.signal,
      });
      if ((result as { status?: unknown }).status === "pending") {
        await sleepAbortable(intervalMs, options.signal);
        continue;
      }
      const typed = result as AsyncPredictionResult;
      const inference = typed.inference_responses?.[0];
      if (inference?.infer_details?.status === 200) {
        return typed as unknown as T;
      }
      const message =
        inference?.response?.detail ||
        inference?.error ||
        "Unknown inference error";
      throw new FlyMyAIError(message, { details: typed });
    }
  }

  /**
   * Fetch the OpenAPI schema for a deployed model (`user/modelName`).
   */
  async openApiSchema(
    model: string,
    options?: { maxRetries?: number | undefined; signal?: AbortSignal | undefined },
  ): Promise<OpenAPISchemaResponse> {
    const [user, modelName] = parseModelSlug(model);
    const managed = await this.send(
      `${this.baseUrl}/${user}/${modelName}/openapi.json`,
      {
        method: "GET",
        headers: this.headers("application/json"),
      },
      {
        signal: options?.signal,
        maxRetries: options?.maxRetries,
      },
    );
    try {
      const data = (await managed.response.json()) as Record<string, unknown>;
      // The gateway returns the bare OpenAPI document (`{ openapi, info, paths, ... }`);
      // also accept a legacy wrapped `{ openapi_schema: {...} }` payload if present.
      const wrapped =
        data["openapi_schema"] &&
        typeof data["openapi_schema"] === "object" &&
        !Array.isArray(data["openapi_schema"])
          ? (data["openapi_schema"] as Record<string, unknown>)
          : data;
      return {
        ...data,
        openapi_schema: wrapped,
        status: typeof data["status"] === "number" ? data["status"] : managed.response.status,
      };
    } finally {
      managed.cleanup();
    }
  }
}

export { DEFAULT_PREDICT_BASE_URL };
