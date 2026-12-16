import { FlyMyAIError, FlyMyAITimeoutError, FlyMyAIValidationError } from "./errors.js";
import { HttpTransport, generateIdempotencyKey, validateTimeoutMs } from "./http.js";
import type { RequestOptions } from "./types.js";

const MAX_SANDBOX_FILE_BYTES = 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const ADAPTIVE_WAIT_INTERVALS_MS = [150, 250, 500, 1_000] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SNAPSHOT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALID_SIZE_TIERS = new Set<string>(["micro", "small", "default", "large"]);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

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
  /** Applied FlyMy.AI app slug (`owner/name`, max 160 UTF-8 bytes). */
  app: string;
  /** Declared `flymy/sandbox` resource in `flymy.yaml` (e.g. `workspace.tool`, max 200 UTF-8 bytes). */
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
  /** Optional fixed poll interval (ms). Omit to use fast adaptive polling (150ms -> 250ms -> 500ms -> 1000ms). */
  readyIntervalMs?: number | undefined;
}

export interface SandboxSummary {
  readonly schema?: string | undefined;
  readonly sandbox: string;
  readonly status: string;
  readonly provider?: string | undefined;
  readonly expires_at?: string | null | undefined;
  readonly held_usd?: string | undefined;
  readonly spent_usd?: string | undefined;
  readonly usd_per_hour?: string | undefined;
  readonly error?: string | null | undefined;
  readonly capabilities?: Readonly<Record<string, boolean>> | undefined;
  readonly [key: string]: unknown;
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
  stdoutTruncated?: boolean | undefined;
  stderrTruncated?: boolean | undefined;
  oomDetected?: boolean | undefined;
  autoResized?: boolean | undefined;
  resizedTo?: Record<string, unknown> | undefined;
  terminationReason?: string | undefined;
  [key: string]: unknown;
}

export interface SandboxReadFileWireResult {
  path: string;
  encoding: string;
  content: string;
  size: number;
  [key: string]: unknown;
}

export interface SandboxFileResult {
  readonly path: string;
  readonly encoding: "base64";
  readonly content: string;
  readonly size: number;
  bytes(): Uint8Array;
  text(): string;
}

export interface SandboxWriteFileResult {
  path?: string | undefined;
  size?: number | undefined;
  written?: boolean | undefined;
  ok?: boolean | undefined;
  [key: string]: unknown;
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
  hotplug_count?: number | undefined;
  live?: boolean | undefined;
  [key: string]: unknown;
}

export interface SandboxSleepResult {
  instance?: string | undefined;
  allocation_id?: string | undefined;
  state?: string | undefined;
  [key: string]: unknown;
}

export interface SandboxResumeResult {
  instance?: string | undefined;
  allocation_id?: string | undefined;
  state?: string | undefined;
  [key: string]: unknown;
}

export interface SandboxSnapshotResult {
  id?: string | undefined;
  name?: string | undefined;
  snapshot?: string | undefined;
  instance?: string | undefined;
  ref?: string | undefined;
  stateful?: boolean | undefined;
  created_at?: string | null | undefined;
  [key: string]: unknown;
}

export interface SandboxSnapshotListResult {
  snapshots: SandboxSnapshotResult[];
}

export interface SandboxSnapshotRestoreResult {
  instance?: string | undefined;
  snapshot?: string | undefined;
  restored?: boolean | undefined;
  [key: string]: unknown;
}

export interface SandboxSnapshotDeleteResult {
  snapshot?: string | undefined;
  deleted?: boolean | undefined;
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
  calls?: unknown[] | undefined;
  [key: string]: unknown;
}

export interface SandboxRevokeResult {
  revoked?: boolean | undefined;
  sandbox?: string | undefined;
  [key: string]: unknown;
}

export interface SandboxListResult {
  schema?: string | undefined;
  sandboxes: SandboxSummary[];
}

export interface SandboxActionMap {
  sandbox_create: { input: Record<string, unknown>; output: SandboxSummary };
  sandbox_list: { input: Record<string, unknown>; output: SandboxListResult };
  sandbox_status: { input: Record<string, unknown>; output: SandboxSummary };
  sandbox_command: { input: Record<string, unknown>; output: SandboxCommandResult };
  sandbox_command_status: { input: Record<string, unknown>; output: SandboxCommandResult };
  sandbox_read_file: { input: Record<string, unknown>; output: SandboxReadFileWireResult };
  sandbox_write_file: { input: Record<string, unknown>; output: SandboxWriteFileResult };
  sandbox_desktop: { input: Record<string, unknown>; output: SandboxDesktopResult };
  sandbox_stop: { input: Record<string, unknown>; output: SandboxSummary };
  sandbox_connect: { input: Record<string, unknown>; output: SandboxConnectResult };
  sandbox_revoke: { input: Record<string, unknown>; output: SandboxRevokeResult };
  sandbox_resize: { input: Record<string, unknown>; output: SandboxResizeResult };
  sandbox_sleep: { input: Record<string, unknown>; output: SandboxSleepResult };
  sandbox_resume: { input: Record<string, unknown>; output: SandboxResumeResult };
  sandbox_snapshot_create: { input: Record<string, unknown>; output: SandboxSnapshotResult };
  sandbox_snapshot_list: { input: Record<string, unknown>; output: SandboxSnapshotListResult };
  sandbox_snapshot_restore: { input: Record<string, unknown>; output: SandboxSnapshotRestoreResult };
  sandbox_snapshot_delete: { input: Record<string, unknown>; output: SandboxSnapshotDeleteResult };
}

export interface SandboxWaitOptions {
  /** Overall monotonic readiness deadline in ms (default 120000). */
  timeoutMs?: number | undefined;
  /** Optional per-poll HTTP timeout in ms (clamped to remaining deadline). */
  requestTimeoutMs?: number | undefined;
  /** Optional fixed poll interval in ms (50..60000). Omit for fast adaptive polling. */
  intervalMs?: number | undefined;
  /** Optional custom HTTP headers forwarded on status polls (excluding Idempotency-Key). */
  headers?: Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
}

function nowMs(): number {
  if (typeof globalThis.performance !== "undefined" && typeof globalThis.performance.now === "function") {
    return globalThis.performance.now();
  }
  return Date.now();
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/** Portable RFC 4648 base64 encoding with zero ambient Node Buffer dependency. */
function encodeBase64(data: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < data.length; i += CHUNK) {
    const slice = data.subarray(i, Math.min(i + CHUNK, data.length));
    let part = "";
    for (let j = 0; j < slice.length; j += 1) {
      part += String.fromCharCode(slice[j] ?? 0);
    }
    binary += part;
  }
  return btoa(binary);
}

/** Strict portable RFC 4648 base64 decoding (rejects non-base64 chars and bad padding). */
function decodeBase64Strict(encoded: string): Uint8Array {
  if (typeof encoded !== "string" || !STRICT_BASE64_RE.test(encoded)) {
    throw new FlyMyAIError("Sandbox file response contains invalid base64 content.", {
      code: "invalid_sandbox_response",
      shouldRetry: false,
    });
  }
  if (encoded.length === 0) {
    return new Uint8Array(0);
  }
  let binary: string;
  try {
    binary = atob(encoded);
  } catch (cause) {
    throw new FlyMyAIError("Sandbox file response base64 could not be decoded.", {
      code: "invalid_sandbox_response",
      shouldRetry: false,
      cause,
    });
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNonEmptyScope(app: unknown, resource: unknown): void {
  if (typeof app !== "string" || app.trim().length === 0 || app.includes("\0") || utf8ByteLength(app) > 160) {
    throw new FlyMyAIValidationError(
      "Sandbox app slug (owner/name) must be a non-empty string of at most 160 UTF-8 bytes.",
      { status: 400 },
    );
  }
  if (
    typeof resource !== "string" ||
    resource.trim().length === 0 ||
    resource.includes("\0") ||
    utf8ByteLength(resource) > 200
  ) {
    throw new FlyMyAIValidationError(
      "Sandbox resource name (e.g. workspace.tool) must be a non-empty string of at most 200 UTF-8 bytes.",
      { status: 400 },
    );
  }
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new FlyMyAIValidationError(`${field} must be a valid sandbox lease UUID.`, { status: 400 });
  }
  return value;
}

function assertIntRange(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new FlyMyAIValidationError(`${field} must be an integer between ${min} and ${max}.`, {
      status: 400,
    });
  }
  return value;
}

function assertStrictBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new FlyMyAIValidationError(`${field} must be a boolean.`, { status: 400 });
  }
  return value;
}

function assertBoundedText(value: unknown, maxBytes: number, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || utf8ByteLength(value) > maxBytes) {
    throw new FlyMyAIValidationError(
      `${field} must be a non-empty string of at most ${maxBytes} UTF-8 bytes.`,
      { status: 400 },
    );
  }
  return value;
}

function assertSandboxPath(path: unknown): string {
  const clean = assertBoundedText(path, 512, "path");
  if (!clean.startsWith("/") || clean.split("/").some((seg) => seg === "..")) {
    throw new FlyMyAIValidationError(
      "path must be an absolute path without '..' traversal segments.",
      { status: 400 },
    );
  }
  return clean;
}

function assertSnapshotName(name: unknown, field: string): string {
  if (typeof name !== "string" || !SNAPSHOT_NAME_RE.test(name)) {
    throw new FlyMyAIValidationError(
      `${field} must start with an alphanumeric character and match [a-zA-Z0-9._-] (max 63 chars).`,
      { status: 400 },
    );
  }
  return name;
}

function validateWaitIntervalMs(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 50 || value > 60_000) {
    throw new FlyMyAIValidationError("intervalMs must be a finite number between 50 and 60000 ms.", {
      status: 400,
    });
  }
  return Math.trunc(value);
}

function stripIdempotencyHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "idempotency-key") {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function resolveExplicitIdempotencyKey(options?: RequestOptions): string | undefined {
  let headerKey: string | undefined;
  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      if (k.toLowerCase() === "idempotency-key") {
        if (headerKey !== undefined) {
          throw new FlyMyAIValidationError("Duplicate Idempotency-Key headers are not allowed.");
        }
        headerKey = v;
      }
    }
  }
  if (options?.idempotencyKey !== undefined && headerKey !== undefined) {
    throw new FlyMyAIValidationError(
      "Specify Idempotency-Key via options.idempotencyKey or headers, not both.",
    );
  }
  return options?.idempotencyKey !== undefined ? options.idempotencyKey : headerKey;
}

function cloneSummary(summary: SandboxSummary): SandboxSummary {
  const copy: Record<string, unknown> = { ...summary };
  if (isPlainRecord(summary.capabilities)) {
    copy.capabilities = Object.freeze({ ...summary.capabilities });
  }
  return Object.freeze(copy) as SandboxSummary;
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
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

function decodeSandboxPayload<A extends SandboxActionName>(
  action: A,
  envelope: unknown,
  idempotencyKey?: string,
): SandboxActionMap[A]["output"] {
  const fail = (reason: string): FlyMyAIError =>
    new FlyMyAIError(`Malformed 2xx response for ${action}: ${reason}`, {
      code: "invalid_sandbox_response",
      idempotencyKey,
      shouldRetry: false,
    });

  if (!isPlainRecord(envelope)) {
    throw fail("expected a JSON object envelope.");
  }

  let payload: unknown = envelope;
  if ("output" in envelope) {
    if (envelope.output === undefined || envelope.output === null) {
      throw fail("envelope 'output' field is missing or null.");
    }
    payload = envelope.output;
  }

  if (action === "sandbox_list") {
    if (Array.isArray(payload)) {
      const summaries = payload.map((item) => validateSummaryObject(item, action, idempotencyKey));
      return { sandboxes: summaries } as SandboxActionMap[A]["output"];
    }
    if (!isPlainRecord(payload) || !Array.isArray(payload.sandboxes)) {
      throw fail("expected 'sandboxes' array.");
    }
    const summaries = (payload.sandboxes as unknown[]).map((item) =>
      validateSummaryObject(item, action, idempotencyKey),
    );
    return {
      ...(typeof payload.schema === "string" ? { schema: payload.schema } : {}),
      sandboxes: summaries,
    } as SandboxActionMap[A]["output"];
  }

  if (!isPlainRecord(payload)) {
    throw fail("expected a JSON object result.");
  }

  switch (action) {
    case "sandbox_create":
    case "sandbox_status":
    case "sandbox_stop":
      return validateSummaryObject(payload, action, idempotencyKey) as SandboxActionMap[A]["output"];

    case "sandbox_command":
    case "sandbox_command_status": {
      const hasExit = typeof payload.exitCode === "number" && Number.isInteger(payload.exitCode);
      const hasPid =
        typeof payload.processId === "number" &&
        Number.isInteger(payload.processId) &&
        payload.processId > 0;
      const hasStatus = typeof payload.status === "string" && payload.status.length > 0;
      if (!hasExit && !hasPid && !hasStatus) {
        throw fail("expected integer exitCode, positive processId, or status string.");
      }
      return payload as SandboxActionMap[A]["output"];
    }

    case "sandbox_read_file": {
      if (
        typeof payload.path !== "string" ||
        typeof payload.encoding !== "string" ||
        typeof payload.content !== "string" ||
        typeof payload.size !== "number" ||
        !Number.isInteger(payload.size) ||
        payload.size < 0
      ) {
        throw fail("expected { path, encoding, content, size } object.");
      }
      return payload as SandboxActionMap[A]["output"];
    }

    case "sandbox_desktop": {
      if (typeof payload.provisioning !== "boolean") {
        throw fail("expected boolean 'provisioning'.");
      }
      if (payload.url !== undefined && payload.url !== null && typeof payload.url !== "string") {
        throw fail("expected string or null 'url'.");
      }
      return {
        url: (payload.url as string | null | undefined) ?? null,
        provisioning: payload.provisioning,
      } as SandboxActionMap[A]["output"];
    }

    case "sandbox_resize": {
      const normalized: Record<string, unknown> = { ...payload };
      if (normalized.ram_gb !== undefined && normalized.ramGb === undefined) {
        normalized.ramGb = normalized.ram_gb;
      } else if (normalized.ramGb !== undefined && normalized.ram_gb === undefined) {
        normalized.ram_gb = normalized.ramGb;
      }
      if (normalized.previous_cpu !== undefined && normalized.previousCpu === undefined) {
        normalized.previousCpu = normalized.previous_cpu;
      } else if (normalized.previousCpu !== undefined && normalized.previous_cpu === undefined) {
        normalized.previous_cpu = normalized.previousCpu;
      }
      if (normalized.previous_ram_gb !== undefined && normalized.previousRamGb === undefined) {
        normalized.previousRamGb = normalized.previous_ram_gb;
      } else if (normalized.previousRamGb !== undefined && normalized.previous_ram_gb === undefined) {
        normalized.previous_ram_gb = normalized.previousRamGb;
      }
      if (normalized.hotplug_count !== undefined && normalized.hotplugCount === undefined) {
        normalized.hotplugCount = normalized.hotplug_count;
      } else if (normalized.hotplugCount !== undefined && normalized.hotplug_count === undefined) {
        normalized.hotplug_count = normalized.hotplugCount;
      }
      return normalized as SandboxActionMap[A]["output"];
    }

    case "sandbox_snapshot_create": {
      const snapId =
        (typeof payload.id === "string" && payload.id) ||
        (typeof payload.name === "string" && payload.name) ||
        (typeof payload.snapshot === "string" && payload.snapshot) ||
        undefined;
      if (!snapId) {
        throw fail("expected non-empty snapshot identifier ('id', 'name', or 'snapshot').");
      }
      return {
        ...payload,
        id: snapId,
        name: snapId,
        snapshot: snapId,
      } as SandboxActionMap[A]["output"];
    }

    case "sandbox_snapshot_list": {
      if (!Array.isArray(payload.snapshots)) {
        throw fail("expected 'snapshots' array.");
      }
      const snaps = (payload.snapshots as unknown[]).map((item) => {
        if (!isPlainRecord(item)) {
          throw fail("snapshot entry must be an object.");
        }
        const snapId =
          (typeof item.id === "string" && item.id) ||
          (typeof item.name === "string" && item.name) ||
          (typeof item.snapshot === "string" && item.snapshot) ||
          undefined;
        return snapId ? { ...item, id: snapId, name: snapId } : { ...item };
      });
      return { snapshots: snaps } as SandboxActionMap[A]["output"];
    }

    default:
      return payload as SandboxActionMap[A]["output"];
  }
}

function validateSummaryObject(
  value: unknown,
  action: SandboxActionName,
  idempotencyKey?: string,
): SandboxSummary {
  if (!isPlainRecord(value) || typeof value.sandbox !== "string" || !UUID_RE.test(value.sandbox) || typeof value.status !== "string" || value.status.length === 0) {
    throw new FlyMyAIError(
      `Malformed 2xx response for ${action}: expected sandbox summary with valid UUID 'sandbox' and non-empty 'status'.`,
      {
        code: "invalid_sandbox_response",
        idempotencyKey,
        shouldRetry: false,
      },
    );
  }
  return cloneSummary(value as SandboxSummary);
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
  #summarySeq = 0;
  #stoppedAtSeq = -1;

  constructor(
    sandboxes: SandboxesResource,
    app: string,
    resource: string,
    summary: SandboxSummary,
  ) {
    assertNonEmptyScope(app, resource);
    assertUuid(summary.sandbox, "sandbox");
    if (typeof summary.status !== "string" || summary.status.length === 0) {
      throw new FlyMyAIValidationError("Sandbox summary requires a non-empty status.");
    }
    this.#sandboxes = sandboxes;
    this.app = app;
    this.resource = resource;
    this.id = summary.sandbox;
    this.#lastSummary = cloneSummary(summary);
  }

  get lastSummary(): SandboxSummary {
    return cloneSummary(this.#lastSummary);
  }

  #recordSummary(next: SandboxSummary, reqSeq: number, isStop: boolean): SandboxSummary {
    const frozen = cloneSummary(next);
    if (isStop) {
      this.#stoppedAtSeq = Math.max(this.#stoppedAtSeq, reqSeq);
      this.#lastSummary = frozen;
      return frozen;
    }
    if (reqSeq >= this.#stoppedAtSeq) {
      this.#lastSummary = frozen;
    }
    return frozen;
  }

  async status(options?: RequestOptions): Promise<SandboxSummary> {
    const seq = ++this.#summarySeq;
    const res = await this.#sandboxes.callAction(
      "sandbox_status",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
    return this.#recordSummary(res, seq, false);
  }

  async waitUntilReady(options?: SandboxWaitOptions): Promise<SandboxSummary> {
    const timeoutMs = validateTimeoutMs(options?.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, "timeoutMs");
    const fixedIntervalMs = validateWaitIntervalMs(options?.intervalMs);
    const requestTimeoutMs =
      options?.requestTimeoutMs !== undefined
        ? validateTimeoutMs(options.requestTimeoutMs, timeoutMs, "requestTimeoutMs")
        : undefined;
    const pollHeaders = stripIdempotencyHeaders(options?.headers);
    const externalSignal = options?.signal;
    const deadline = nowMs() + timeoutMs;

    for (let poll = 0; ; poll += 1) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason ?? new Error("Wait aborted");
      }
      const remainingBefore = Math.floor(deadline - nowMs());
      if (remainingBefore <= 0) {
        throw new FlyMyAITimeoutError(
          `Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`,
          { shouldRetry: false, details: { sandbox: this.id, lastSummary: this.lastSummary } },
        );
      }

      const pollController = new AbortController();
      const pollTimeoutBudget =
        requestTimeoutMs !== undefined
          ? Math.min(requestTimeoutMs, remainingBefore)
          : remainingBefore;
      let deadlineHit = false;
      const pollTimer = setTimeout(() => {
        deadlineHit = true;
        pollController.abort(
          new FlyMyAITimeoutError(
            `Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`,
            { shouldRetry: false, details: { sandbox: this.id, lastSummary: this.lastSummary } },
          ),
        );
      }, Math.max(1, pollTimeoutBudget));

      const onExternalAbort = (): void => {
        pollController.abort(externalSignal?.reason ?? new Error("Wait aborted"));
      };
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

      let current: SandboxSummary;
      try {
        current = await this.status({
          signal: pollController.signal,
          headers: pollHeaders,
          ...(pollTimeoutBudget >= 100 ? { timeoutMs: pollTimeoutBudget } : {}),
        });
      } catch (err) {
        if (deadlineHit && !externalSignal?.aborted) {
          throw new FlyMyAITimeoutError(
            `Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`,
            {
              shouldRetry: false,
              details: { sandbox: this.id, lastSummary: this.lastSummary },
              cause: err,
            },
          );
        }
        throw err;
      } finally {
        clearTimeout(pollTimer);
        externalSignal?.removeEventListener("abort", onExternalAbort);
      }

      const state = String(current.status ?? "").toLowerCase();
      if (state === "running") {
        if (nowMs() > deadline) {
          throw new FlyMyAITimeoutError(
            `Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`,
            { shouldRetry: false, details: { sandbox: this.id, lastSummary: current } },
          );
        }
        return current;
      }
      if (state === "failed" || state === "stopped" || state === "stopping" || state === "deleted") {
        throw new FlyMyAIError(
          `Sandbox ${this.id} entered terminal state "${state}" before becoming ready.`,
          {
            code: "sandbox_terminal_state",
            shouldRetry: false,
            details: { sandbox: this.id, status: state, lastSummary: current },
          },
        );
      }
      const remainingAfter = Math.floor(deadline - nowMs());
      if (remainingAfter <= 0) {
        throw new FlyMyAITimeoutError(
          `Sandbox ${this.id} did not become ready within ${timeoutMs}ms.`,
          { shouldRetry: false, details: { sandbox: this.id, lastSummary: current } },
        );
      }
      const baseDelay =
        fixedIntervalMs !== undefined
          ? fixedIntervalMs
          : Math.round(
              (ADAPTIVE_WAIT_INTERVALS_MS[Math.min(poll, ADAPTIVE_WAIT_INTERVALS_MS.length - 1)] ?? 1_000) *
                (0.9 + Math.random() * 0.2),
            );
      await delayMs(Math.min(baseDelay, remainingAfter), externalSignal);
    }
  }

  async runCommand(command: string, options?: RunCommandOptions): Promise<SandboxCommandResult> {
    const cleanCmd = assertBoundedText(command, 32_768, "command");
    const timeoutSeconds =
      options?.timeoutSeconds !== undefined
        ? assertIntRange(options.timeoutSeconds, 1, 20, "timeoutSeconds")
        : 20;
    const detached =
      options?.detached !== undefined ? assertStrictBoolean(options.detached, "detached") : false;
    const autoResizeOnOOM =
      options?.autoResizeOnOOM !== undefined
        ? assertStrictBoolean(options.autoResizeOnOOM, "autoResizeOnOOM")
        : false;
    const retryOnOOM =
      options?.retryOnOOM !== undefined
        ? assertStrictBoolean(options.retryOnOOM, "retryOnOOM")
        : false;

    if (detached && (autoResizeOnOOM || retryOnOOM)) {
      throw new FlyMyAIValidationError(
        "autoResizeOnOOM and retryOnOOM cannot be enabled for detached commands.",
        { status: 400 },
      );
    }
    if (retryOnOOM && !autoResizeOnOOM) {
      throw new FlyMyAIValidationError("retryOnOOM requires autoResizeOnOOM: true.", { status: 400 });
    }

    const input: Record<string, unknown> = {
      sandbox: this.id,
      command: cleanCmd,
      timeout_seconds: timeoutSeconds,
      detached,
    };
    if (autoResizeOnOOM === true) {
      input.auto_resize_on_oom = true;
    }
    if (retryOnOOM === true) {
      input.retry_on_oom = true;
    }
    return this.#sandboxes.callAction(
      "sandbox_command",
      { app: this.app, resource: this.resource, input },
      options,
    );
  }

  async commandStatus(processId: number, options?: RequestOptions): Promise<SandboxCommandResult> {
    const pid = assertIntRange(processId, 1, 2_147_483_647, "processId");
    return this.#sandboxes.callAction(
      "sandbox_command_status",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, process_id: pid } },
      options,
    );
  }

  async readFile(path: string, options?: RequestOptions): Promise<SandboxFileResult> {
    const cleanPath = assertSandboxPath(path);
    const raw = await this.#sandboxes.callAction(
      "sandbox_read_file",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, path: cleanPath } },
      options,
    );
    if (raw.encoding !== "base64") {
      throw new FlyMyAIError(
        `Malformed sandbox_read_file response: unsupported encoding "${String(raw.encoding)}" (expected "base64").`,
        { code: "invalid_sandbox_response", shouldRetry: false },
      );
    }
    if (raw.size > MAX_SANDBOX_FILE_BYTES) {
      throw new FlyMyAIError("Malformed sandbox_read_file response: size exceeds 1 MiB limit.", {
        code: "invalid_sandbox_response",
        shouldRetry: false,
      });
    }
    const decoded = decodeBase64Strict(raw.content);
    if (decoded.byteLength !== raw.size) {
      throw new FlyMyAIError(
        `Malformed sandbox_read_file response: declared size ${raw.size} does not match decoded length ${decoded.byteLength}.`,
        { code: "invalid_sandbox_response", shouldRetry: false },
      );
    }
    const resolvedPath = raw.path || cleanPath;
    const content = raw.content;
    const size = raw.size;
    return {
      path: resolvedPath,
      encoding: "base64",
      content,
      size,
      bytes(): Uint8Array {
        return new Uint8Array(decoded);
      },
      text(): string {
        return UTF8_DECODER.decode(decoded);
      },
    };
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<SandboxWriteFileResult> {
    const cleanPath = assertSandboxPath(path);
    if (typeof content !== "string" && !(content instanceof Uint8Array)) {
      throw new FlyMyAIValidationError("content must be a string or Uint8Array.", { status: 400 });
    }
    const rawBytes = typeof content === "string" ? UTF8_ENCODER.encode(content) : content;
    if (rawBytes.byteLength > MAX_SANDBOX_FILE_BYTES) {
      throw new FlyMyAIValidationError("Sandbox files are at most 1 MiB.", { status: 413 });
    }
    return this.#sandboxes.callAction(
      "sandbox_write_file",
      {
        app: this.app,
        resource: this.resource,
        input: {
          sandbox: this.id,
          path: cleanPath,
          content_base64: encodeBase64(rawBytes),
        },
      },
      options,
    );
  }

  /** Live Fluid resize (QEMU CPU/RAM hotplug up or virtio-balloon shrink down). */
  async resize(input: SandboxResizeInput, options?: RequestOptions): Promise<SandboxResizeResult> {
    if (!isPlainRecord(input) || (input.cpu === undefined && input.ramGb === undefined)) {
      throw new FlyMyAIValidationError("Specify cpu and/or ramGb for sandbox resize.", {
        status: 400,
      });
    }
    const payload: Record<string, unknown> = { sandbox: this.id };
    if (input.cpu !== undefined) {
      payload.cpu = assertIntRange(input.cpu, 1, 32, "cpu");
    }
    if (input.ramGb !== undefined) {
      payload.ram_gb = assertIntRange(input.ramGb, 1, 64, "ramGb");
    }
    return this.#sandboxes.callAction(
      "sandbox_resize",
      { app: this.app, resource: this.resource, input: payload },
      options,
    );
  }

  async sleep(options?: RequestOptions): Promise<SandboxSleepResult> {
    return this.#sandboxes.callAction(
      "sandbox_sleep",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async resume(options?: RequestOptions): Promise<SandboxResumeResult> {
    return this.#sandboxes.callAction(
      "sandbox_resume",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async snapshot(name?: string, options?: RequestOptions): Promise<SandboxSnapshotResult> {
    const input: Record<string, unknown> = { sandbox: this.id };
    if (name !== undefined && name.length > 0) {
      input.name = assertSnapshotName(name, "name");
    }
    return this.#sandboxes.callAction(
      "sandbox_snapshot_create",
      { app: this.app, resource: this.resource, input },
      options,
    );
  }

  async listSnapshots(options?: RequestOptions): Promise<SandboxSnapshotListResult> {
    return this.#sandboxes.callAction(
      "sandbox_snapshot_list",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async restoreSnapshot(
    snapshot: string,
    options?: RequestOptions,
  ): Promise<SandboxSnapshotRestoreResult> {
    const snap = assertSnapshotName(snapshot, "snapshot");
    return this.#sandboxes.callAction(
      "sandbox_snapshot_restore",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, snapshot: snap } },
      options,
    );
  }

  async deleteSnapshot(
    snapshot: string,
    options?: RequestOptions,
  ): Promise<SandboxSnapshotDeleteResult> {
    const snap = assertSnapshotName(snapshot, "snapshot");
    return this.#sandboxes.callAction(
      "sandbox_snapshot_delete",
      { app: this.app, resource: this.resource, input: { sandbox: this.id, snapshot: snap } },
      options,
    );
  }

  async desktop(options?: RequestOptions): Promise<SandboxDesktopResult> {
    return this.#sandboxes.callAction(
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
  async connect(options?: RequestOptions): Promise<SandboxConnectResult> {
    return this.#sandboxes.callAction(
      "sandbox_connect",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async revoke(options?: RequestOptions): Promise<SandboxRevokeResult> {
    return this.#sandboxes.callAction(
      "sandbox_revoke",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
  }

  async stop(options?: RequestOptions): Promise<SandboxSummary> {
    const seq = ++this.#summarySeq;
    const res = await this.#sandboxes.callAction(
      "sandbox_stop",
      { app: this.app, resource: this.resource, input: { sandbox: this.id } },
      options,
    );
    return this.#recordSummary(res, seq, true);
  }
}

export class SandboxesResource {
  #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  async callAction<A extends SandboxActionName>(
    action: A,
    params: SandboxAppScope & { input?: SandboxActionMap[A]["input"] | undefined },
    options?: RequestOptions,
  ): Promise<SandboxActionMap[A]["output"]> {
    assertNonEmptyScope(params.app, params.resource);
    const isRead = READ_ACTIONS.has(action);
    const explicitKey = resolveExplicitIdempotencyKey(options);
    const effectiveKey =
      explicitKey !== undefined ? explicitKey : !isRead ? generateIdempotencyKey() : undefined;

    const cleanHeaders = stripIdempotencyHeaders(options?.headers);
    const effectiveOptions: RequestOptions = {
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(cleanHeaders !== undefined ? { headers: cleanHeaders } : {}),
      ...(effectiveKey !== undefined ? { idempotencyKey: effectiveKey } : {}),
    };

    const envelope = await this.#http.request<unknown>({
      method: "POST",
      path: `/api/v1/agents/apps/sandbox/${encodeURIComponent(action)}/`,
      body: {
        app: params.app,
        resource: params.resource,
        input: params.input ?? {},
      },
      requireIdempotencyKey: !isRead,
      retryable: isRead,
      options: effectiveOptions,
    });
    return decodeSandboxPayload(action, envelope, effectiveKey);
  }

  async create(input: CreateSandboxInput, options?: RequestOptions): Promise<FlyMySandbox> {
    // Snapshot all scope, create arguments, and wait options BEFORE the first await.
    const app = input.app;
    const resource = input.resource;
    assertNonEmptyScope(app, resource);

    const ttlSeconds =
      input.ttlSeconds !== undefined
        ? assertIntRange(input.ttlSeconds, 60, 900, "ttlSeconds")
        : 300;
    const waitUntilReady =
      input.waitUntilReady !== undefined
        ? assertStrictBoolean(input.waitUntilReady, "waitUntilReady")
        : false;
    const readyTimeoutMs =
      input.readyTimeoutMs !== undefined
        ? validateTimeoutMs(input.readyTimeoutMs, DEFAULT_WAIT_TIMEOUT_MS, "readyTimeoutMs")
        : undefined;
    const readyIntervalMs = validateWaitIntervalMs(input.readyIntervalMs);

    const args: Record<string, unknown> = { ttl_seconds: ttlSeconds };
    if (input.size !== undefined) {
      if (typeof input.size !== "string" || !VALID_SIZE_TIERS.has(input.size)) {
        throw new FlyMyAIValidationError("size must be one of micro, small, default, large.", {
          status: 400,
        });
      }
      args.size = input.size;
    }
    if (input.gpu !== undefined) {
      if (!isPlainRecord(input.gpu)) {
        throw new FlyMyAIValidationError("gpu must be an object with { count, memoryGb }.", {
          status: 400,
        });
      }
      const gpuCount = assertIntRange(input.gpu.count, 0, 8, "gpu.count");
      const gpuMemoryGb = assertIntRange(input.gpu.memoryGb, 0, 4096, "gpu.memoryGb");
      if (gpuCount > 0 && gpuMemoryGb <= 0) {
        throw new FlyMyAIValidationError("gpu.memoryGb must be > 0 when gpu.count > 0.", {
          status: 400,
        });
      }
      if (gpuCount === 0 && gpuMemoryGb > 0) {
        throw new FlyMyAIValidationError("gpu.memoryGb requires gpu.count > 0.", { status: 400 });
      }
      if (gpuCount > 0) {
        args.gpu_count = gpuCount;
        args.gpu_memory_gb = gpuMemoryGb;
      }
    }
    if (input.fromSnapshot !== undefined) {
      args.from_snapshot = assertBoundedText(input.fromSnapshot, 128, "fromSnapshot");
    }
    if (input.fluidMaxCpu !== undefined) {
      args.fluid_max_cpu = assertIntRange(input.fluidMaxCpu, 1, 32, "fluidMaxCpu");
    }
    if (input.fluidMaxRamGb !== undefined) {
      args.fluid_max_ram_gb = assertIntRange(input.fluidMaxRamGb, 1, 64, "fluidMaxRamGb");
    }
    if (input.idleSleepSeconds !== undefined) {
      args.idle_sleep_seconds = assertIntRange(
        input.idleSleepSeconds,
        60,
        86_400,
        "idleSleepSeconds",
      );
    }

    const explicitKey = resolveExplicitIdempotencyKey(options);
    const createIdempotencyKey =
      explicitKey !== undefined ? explicitKey : generateIdempotencyKey();
    const pollHeaders = stripIdempotencyHeaders(options?.headers);
    const pollRequestTimeoutMs = options?.timeoutMs;
    const callerSignal = options?.signal;

    const createOpts: RequestOptions = {
      ...(callerSignal !== undefined ? { signal: callerSignal } : {}),
      ...(pollRequestTimeoutMs !== undefined ? { timeoutMs: pollRequestTimeoutMs } : {}),
      ...(pollHeaders !== undefined ? { headers: pollHeaders } : {}),
      idempotencyKey: createIdempotencyKey,
    };

    const summary = await this.callAction(
      "sandbox_create",
      { app, resource, input: args },
      createOpts,
    );
    const sb = new FlyMySandbox(this, app, resource, summary);

    // Zero-poll fast path: skip waitUntilReady if the backend already returned running.
    if (waitUntilReady && String(summary.status).toLowerCase() !== "running") {
      try {
        await sb.waitUntilReady({
          timeoutMs: readyTimeoutMs,
          requestTimeoutMs: pollRequestTimeoutMs,
          intervalMs: readyIntervalMs,
          headers: pollHeaders,
          signal: callerSignal,
        });
      } catch (err) {
        const recoveryDetails = {
          phase: "wait_until_ready",
          sandbox: sb.id,
          app,
          resource,
          lastSummary: sb.lastSummary,
        };
        if (err instanceof FlyMyAITimeoutError) {
          throw new FlyMyAITimeoutError(err.message, {
            code: err.code ?? "sandbox_ready_timeout",
            idempotencyKey: createIdempotencyKey,
            shouldRetry: false,
            details: recoveryDetails,
            cause: err,
          });
        }
        if (err instanceof FlyMyAIError) {
          throw new FlyMyAIError(err.message, {
            status: err.status,
            code: err.code ?? "sandbox_ready_failed",
            requestId: err.requestId,
            idempotencyKey: createIdempotencyKey,
            shouldRetry: false,
            details: recoveryDetails,
            cause: err,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new FlyMyAIError(
          `Sandbox ${sb.id} was created, but waiting for readiness failed: ${message}`,
          {
            code: "sandbox_ready_failed",
            idempotencyKey: createIdempotencyKey,
            shouldRetry: false,
            details: recoveryDetails,
            cause: err,
          },
        );
      }
    }
    return sb;
  }

  get(app: string, resource: string, sandboxId: string): FlyMySandbox {
    assertNonEmptyScope(app, resource);
    const id = assertUuid(sandboxId, "sandboxId");
    return new FlyMySandbox(this, app, resource, { sandbox: id, status: "unknown" });
  }

  async list(
    scope: SandboxAppScope,
    options?: RequestOptions,
  ): Promise<SandboxSummary[]> {
    const res = await this.callAction(
      "sandbox_list",
      { app: scope.app, resource: scope.resource, input: {} },
      options,
    );
    return res.sandboxes;
  }
}
