/**
 * Error hierarchy for @flymyai/sdk with automatic credential redaction
 * and x-should-retry classification.
 */

export interface FlyMyAIErrorOptions {
  status?: number | undefined;
  code?: string | undefined;
  requestId?: string | undefined;
  shouldRetry?: boolean | undefined;
  retryAfterMs?: number | undefined;
  details?: unknown;
  cause?: unknown;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /fly-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
  /sk-[A-Za-z0-9_-]{16,}/g,
];

export function redactSecrets(input: string, extraSecret?: string): string {
  let out = input;
  if (extraSecret && extraSecret.length >= 6) {
    out = out.split(extraSecret).join("[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

export class FlyMyAIError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly requestId: string | undefined;
  readonly shouldRetry: boolean | undefined;
  readonly retryAfterMs: number | undefined;
  readonly details: unknown;

  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(redactSecrets(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "FlyMyAIError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.shouldRetry = options.shouldRetry;
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details;
  }
}

export class FlyMyAIAuthError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, shouldRetry: false });
    this.name = "FlyMyAIAuthError";
  }
}

export class FlyMyAIBalanceError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, status: options.status ?? 402, shouldRetry: false });
    this.name = "FlyMyAIBalanceError";
  }
}

export class FlyMyAIConflictError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, status: options.status ?? 409, shouldRetry: false });
    this.name = "FlyMyAIConflictError";
  }
}

export class FlyMyAIRateLimitError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, status: options.status ?? 429, shouldRetry: options.shouldRetry ?? true });
    this.name = "FlyMyAIRateLimitError";
  }
}

export class FlyMyAIValidationError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, status: options.status ?? 400, shouldRetry: false });
    this.name = "FlyMyAIValidationError";
  }
}

export class FlyMyAINotFoundError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, status: options.status ?? 404, shouldRetry: false });
    this.name = "FlyMyAINotFoundError";
  }
}

export class FlyMyAITimeoutError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, shouldRetry: options.shouldRetry ?? true });
    this.name = "FlyMyAITimeoutError";
  }
}

export class FlyMyAIStreamError extends FlyMyAIError {
  readonly eventsReceived: number;
  readonly data: unknown;

  constructor(
    message: string,
    options: FlyMyAIErrorOptions & { eventsReceived: number; data: unknown },
  ) {
    super(message, { ...options, shouldRetry: false });
    this.name = "FlyMyAIStreamError";
    this.eventsReceived = options.eventsReceived;
    this.data = options.data;
  }
}

export class FlyMyAIStreamInterrupted extends FlyMyAIError {
  readonly eventsReceived: number;

  constructor(
    message: string,
    options: FlyMyAIErrorOptions & { eventsReceived: number },
  ) {
    super(message, { ...options, shouldRetry: false });
    this.name = "FlyMyAIStreamInterrupted";
    this.eventsReceived = options.eventsReceived;
  }
}

export class FlyMyAISSEParseError extends FlyMyAIError {
  constructor(message: string, options: FlyMyAIErrorOptions = {}) {
    super(message, { ...options, shouldRetry: false });
    this.name = "FlyMyAISSEParseError";
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export function parseShouldRetryHeader(headerValue: string | null): boolean | undefined {
  if (!headerValue) {
    return undefined;
  }
  const normalized = headerValue.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return undefined;
}

function extractMessageFromBody(body: unknown, fallback: string): { message: string; code?: string } {
  if (typeof body === "string" && body.trim().length > 0) {
    return { message: body.trim() };
  }
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    const code = typeof rec["code"] === "string" ? rec["code"] : undefined;
    if (typeof rec["detail"] === "string" && rec["detail"].trim().length > 0) {
      return code ? { message: rec["detail"], code } : { message: rec["detail"] };
    }
    if (typeof rec["error"] === "string" && rec["error"].trim().length > 0) {
      return code ? { message: rec["error"], code } : { message: rec["error"] };
    }
    if (typeof rec["message"] === "string" && rec["message"].trim().length > 0) {
      return code ? { message: rec["message"], code } : { message: rec["message"] };
    }
    const entries = Object.entries(rec)
      .filter(([, v]) => typeof v === "string" || (Array.isArray(v) && v.length > 0))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map(String).join(", ") : String(v)}`);
    if (entries.length > 0) {
      return code ? { message: entries.join("; "), code } : { message: entries.join("; ") };
    }
  }
  return { message: fallback };
}

export function createErrorFromResponse(
  status: number,
  body: unknown,
  headers: Headers,
  apiKey?: string,
): FlyMyAIError {
  const { message, code } = extractMessageFromBody(body, `FlyMy.AI API request failed with HTTP ${status}`);
  const safeMessage = redactSecrets(message, apiKey);
  const requestId = headers.get("x-request-id") ?? headers.get("cf-ray") ?? undefined;
  const shouldRetryHeader = parseShouldRetryHeader(headers.get("x-should-retry"));
  const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"));

  const defaultRetry = status === 408 || status === 429 || (status >= 500 && status <= 599);
  const opts: FlyMyAIErrorOptions = {
    status,
    code,
    requestId,
    shouldRetry: shouldRetryHeader ?? defaultRetry,
    retryAfterMs,
    details: body,
  };

  if (status === 401 || status === 403) {
    return new FlyMyAIAuthError(safeMessage, opts);
  }
  if (status === 402) {
    return new FlyMyAIBalanceError(safeMessage, opts);
  }
  if (status === 400 || status === 422) {
    return new FlyMyAIValidationError(safeMessage, opts);
  }
  if (status === 404) {
    return new FlyMyAINotFoundError(safeMessage, opts);
  }
  if (status === 409) {
    return new FlyMyAIConflictError(safeMessage, opts);
  }
  if (status === 429) {
    return new FlyMyAIRateLimitError(safeMessage, opts);
  }
  return new FlyMyAIError(safeMessage, opts);
}
