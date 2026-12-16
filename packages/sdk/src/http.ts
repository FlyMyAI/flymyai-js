import {
  FlyMyAIError,
  FlyMyAITimeoutError,
  FlyMyAIValidationError,
  MAX_RETRY_AFTER_MS,
  createErrorFromResponse,
  redactSecrets,
} from "./errors.js";
import type { FlyMyAIClientOptions, RequestOptions } from "./types.js";

export const DEFAULT_BASE_URL = "https://backend.flymy.ai";
export const DEFAULT_GATEWAY_BASE_URL = "https://api.flymy.ai";
export const SDK_VERSION = "0.1.0";
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Validates that a timeout option is a finite number in [100, 2^31 - 1] ms so
 * `Infinity`, `NaN`, or oversized values never overflow Node's 32-bit timer into 1 ms.
 */
export function validateTimeoutMs(
  value: number | undefined,
  fallback: number,
  optionName: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 100 || value > MAX_TIMEOUT_MS) {
    throw new FlyMyAIError(
      `Invalid ${optionName}: expected a finite number between 100 and ${MAX_TIMEOUT_MS} ms.`,
    );
  }
  return Math.trunc(value);
}

export interface HttpRequestSpec {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined> | undefined;
  body?: unknown;
  formData?: FormData | undefined;
  requireIdempotencyKey?: boolean | undefined;
  /** Explicit override allowing retries for idempotent read-only POST endpoints. */
  retryable?: boolean | undefined;
  options?: RequestOptions | undefined;
}

export function generateIdempotencyKey(prefix = "fmts"): string {
  const uuid =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${uuid}`;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    throw new FlyMyAIError("Invalid FlyMy.AI baseUrl: must start with http:// or https://");
  }
  return trimmed;
}

function buildUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${normalizedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Request aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function computeBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined && retryAfterMs >= 0 && retryAfterMs <= MAX_RETRY_AFTER_MS) {
    return retryAfterMs;
  }
  const exp = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
  // Bounded jitter between 0.75x and 1.0x to avoid thundering herds.
  const jitter = 0.75 + Math.random() * 0.25;
  return Math.round(exp * jitter);
}

export class HttpTransport {
  readonly baseUrl: string;
  readonly gatewayBaseUrl: string;
  #apiKey: string;
  #fetchImpl: typeof globalThis.fetch;
  #maxRetries: number;
  #retryBaseDelayMs: number;
  #retryMaxDelayMs: number;
  #defaultTimeoutMs: number;
  #userAgent: string;

  constructor(options: FlyMyAIClientOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new FlyMyAIError("FlyMyAI client requires a non-empty apiKey.");
    }
    this.#apiKey = options.apiKey.trim();
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.gatewayBaseUrl = normalizeBaseUrl(options.gatewayBaseUrl ?? DEFAULT_GATEWAY_BASE_URL);
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new FlyMyAIError("Global fetch is unavailable; pass a custom fetch implementation.");
    }
    this.#fetchImpl = fetchFn;
    const maxRetries = options.maxRetries ?? 2;
    if (typeof maxRetries !== "number" || !Number.isFinite(maxRetries) || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) {
      throw new FlyMyAIValidationError("Invalid maxRetries: expected an integer between 0 and 20.");
    }
    const retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    if (typeof retryBaseDelayMs !== "number" || !Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > 60_000) {
      throw new FlyMyAIValidationError("Invalid retryBaseDelayMs: expected a finite number between 0 and 60000 ms.");
    }
    const clampedBaseDelayMs = Math.max(10, Math.trunc(retryBaseDelayMs));
    const retryMaxDelayMs = options.retryMaxDelayMs ?? 8000;
    if (typeof retryMaxDelayMs !== "number" || !Number.isFinite(retryMaxDelayMs) || retryMaxDelayMs < 0 || retryMaxDelayMs > MAX_RETRY_AFTER_MS) {
      throw new FlyMyAIValidationError(
        `Invalid retryMaxDelayMs: expected a finite number between 0 and ${MAX_RETRY_AFTER_MS} ms.`,
      );
    }
    this.#maxRetries = maxRetries;
    this.#retryBaseDelayMs = clampedBaseDelayMs;
    this.#retryMaxDelayMs = Math.max(clampedBaseDelayMs, Math.trunc(retryMaxDelayMs));
    this.#defaultTimeoutMs = validateTimeoutMs(options.timeoutMs, 60_000, "timeoutMs");
    this.#userAgent = options.userAgent ?? `@flymyai/sdk/${SDK_VERSION}`;
  }

  async request<T>(spec: HttpRequestSpec): Promise<T> {
    const url = buildUrl(this.baseUrl, spec.path, spec.query);
    const opts = spec.options;
    const timeoutMs = validateTimeoutMs(opts?.timeoutMs, this.#defaultTimeoutMs, "timeoutMs");

    // Snapshot caller headers once before the retry loop and resolve Idempotency-Key unambiguously.
    const snapshotHeaders: Array<[string, string]> = [];
    let headerIdempotencyKey: string | undefined;
    if (opts?.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (k.toLowerCase() === "idempotency-key") {
          if (headerIdempotencyKey !== undefined) {
            throw new FlyMyAIValidationError("Duplicate Idempotency-Key headers are not allowed.");
          }
          headerIdempotencyKey = v;
        } else {
          snapshotHeaders.push([k, v]);
        }
      }
    }

    if (opts?.idempotencyKey !== undefined && headerIdempotencyKey !== undefined) {
      throw new FlyMyAIValidationError(
        "Specify Idempotency-Key via options.idempotencyKey or headers, not both.",
      );
    }

    const explicitKey =
      opts?.idempotencyKey !== undefined ? opts.idempotencyKey : headerIdempotencyKey;
    const idempotencyKey =
      explicitKey !== undefined
        ? explicitKey
        : spec.requireIdempotencyKey
          ? generateIdempotencyKey()
          : undefined;

    if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)) {
      throw new FlyMyAIValidationError(
        "Idempotency-Key must be non-blank printable ASCII (1-255 chars).",
        { idempotencyKey },
      );
    }

    // Serialize JSON payload once before entering the retry loop so caller mutations cannot alter retries.
    let serializedBody: BodyInit | undefined;
    let isJsonBody = false;
    if (spec.formData !== undefined) {
      serializedBody = spec.formData;
    } else if (spec.body !== undefined) {
      serializedBody = JSON.stringify(spec.body);
      isJsonBody = true;
    }

    const canRetryMethod =
      spec.method === "GET" ||
      spec.method === "DELETE" ||
      idempotencyKey !== undefined ||
      spec.retryable === true;

    for (let attempt = 0; ; attempt += 1) {
      const headers = new Headers();
      headers.set("Accept", "application/json");
      headers.set("X-API-KEY", this.#apiKey);
      headers.set("User-Agent", this.#userAgent);
      for (const [k, v] of snapshotHeaders) {
        headers.set(k, v);
      }
      if (idempotencyKey !== undefined) {
        headers.set("Idempotency-Key", idempotencyKey);
      }
      if (isJsonBody) {
        headers.set("Content-Type", "application/json");
      }

      const controller = new AbortController();
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new FlyMyAITimeoutError(`Request to ${spec.path} timed out after ${timeoutMs} ms`, {
            idempotencyKey,
          }),
        );
      }, timeoutMs);

      const onExternalAbort = (): void => {
        controller.abort(opts?.signal?.reason ?? new Error("Request aborted"));
      };
      if (opts?.signal) {
        if (opts.signal.aborted) {
          clearTimeout(timeoutTimer);
          throw opts.signal.reason ?? new Error("Request aborted");
        }
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      let got2xxHeaders = false;
      let non2xxStatus: number | undefined;
      let non2xxHeaders: Headers | undefined;
      try {
        const init: RequestInit = {
          method: spec.method,
          headers,
          redirect: "error",
          signal: controller.signal,
        };
        if (serializedBody !== undefined) {
          init.body = serializedBody;
        }

        const response = await this.#fetchImpl(url, init);
        if (response.status === 204) {
          return undefined as T;
        }

        got2xxHeaders = response.ok;
        if (!response.ok) {
          non2xxStatus = response.status;
          non2xxHeaders = response.headers;
        }
        const contentType = response.headers.get("content-type") ?? "";
        let parsedBody: unknown;
        if (contentType.includes("application/json")) {
          const text = await response.text();
          try {
            parsedBody = text.length > 0 ? (JSON.parse(text) as unknown) : null;
          } catch {
            parsedBody = null;
          }
        } else {
          parsedBody = await response.text();
        }

        if (response.ok) {
          return parsedBody as T;
        }

        const err = createErrorFromResponse(
          response.status,
          parsedBody,
          response.headers,
          this.#apiKey,
          { idempotencyKey },
        );
        if (attempt < this.#maxRetries && canRetryMethod && err.shouldRetry === true) {
          clearTimeout(timeoutTimer);
          opts?.signal?.removeEventListener("abort", onExternalAbort);
          const delay = computeBackoffMs(
            attempt,
            this.#retryBaseDelayMs,
            this.#retryMaxDelayMs,
            err.retryAfterMs,
          );
          await sleep(delay, opts?.signal);
          continue;
        }
        throw err;
      } catch (rawErr) {
        if (opts?.signal?.aborted) {
          throw rawErr;
        }
        // Preserve server status and x-should-retry header when a non-2xx error body read fails.
        if (non2xxStatus !== undefined && non2xxHeaders !== undefined && !(rawErr instanceof FlyMyAIError)) {
          const headerErr = createErrorFromResponse(
            non2xxStatus,
            null,
            non2xxHeaders,
            this.#apiKey,
            { idempotencyKey },
          );
          if (attempt < this.#maxRetries && canRetryMethod && headerErr.shouldRetry === true) {
            clearTimeout(timeoutTimer);
            opts?.signal?.removeEventListener("abort", onExternalAbort);
            const delay = computeBackoffMs(
              attempt,
              this.#retryBaseDelayMs,
              this.#retryMaxDelayMs,
              headerErr.retryAfterMs,
            );
            await sleep(delay, opts?.signal);
            continue;
          }
          throw headerErr;
        }
        const err = timedOut
          ? new FlyMyAITimeoutError(`Request to ${spec.path} timed out after ${timeoutMs} ms`, {
              idempotencyKey,
              shouldRetry: !got2xxHeaders,
              cause: rawErr,
            })
          : rawErr;

        // Never retry after 2xx headers have arrived.
        if (got2xxHeaders) {
          if (err instanceof FlyMyAIError) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          throw new FlyMyAIError(
            `Response body read failed for ${spec.method} ${spec.path}: ${redactSecrets(message, this.#apiKey)}`,
            { idempotencyKey, shouldRetry: false, cause: err },
          );
        }

        if (err instanceof FlyMyAIError) {
          if (attempt < this.#maxRetries && canRetryMethod && err.shouldRetry === true) {
            clearTimeout(timeoutTimer);
            opts?.signal?.removeEventListener("abort", onExternalAbort);
            const delay = computeBackoffMs(
              attempt,
              this.#retryBaseDelayMs,
              this.#retryMaxDelayMs,
              err.retryAfterMs,
            );
            await sleep(delay, opts?.signal);
            continue;
          }
          throw err;
        }
        if (attempt < this.#maxRetries && canRetryMethod) {
          clearTimeout(timeoutTimer);
          opts?.signal?.removeEventListener("abort", onExternalAbort);
          const delay = computeBackoffMs(attempt, this.#retryBaseDelayMs, this.#retryMaxDelayMs);
          await sleep(delay, opts?.signal);
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new FlyMyAIError(
          `Network error calling ${spec.method} ${spec.path}: ${redactSecrets(message, this.#apiKey)}`,
          { idempotencyKey, shouldRetry: true, cause: err },
        );
      } finally {
        clearTimeout(timeoutTimer);
        opts?.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
