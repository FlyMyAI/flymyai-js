import { DEFAULT_GATEWAY_BASE_URL, FlyMyAIError } from "@flymyai/sdk";

export type GatewayProviderProtocol = "openai" | "anthropic" | "google";

export interface GatewayConfigInput {
  apiKey: string;
  endpointId: string;
  protocol: GatewayProviderProtocol;
  gatewayBaseUrl?: string | undefined;
}

export interface FlyMyAIGatewayConfig {
  readonly baseURL: string;
  readonly apiKey: string;
}

const ENDPOINT_ID_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

/**
 * Returns drop-in `baseURL` and `apiKey` for official `@ai-sdk/openai`, `@ai-sdk/anthropic`,
 * `@ai-sdk/google`, or provider SDK clients routed through the FlyMy.AI Model Gateway (pass-through).
 *
 * The `baseURL` ends where the provider SDK appends its own path, so the final request lands on the
 * gateway route for that protocol:
 * - `openai`: `<baseURL>/chat/completions` resolves to `.../openai/v1/chat/completions`
 * - `anthropic`: `<baseURL>/messages` resolves to `.../anthropic/v1/messages` (the Anthropic SDK's own
 *   default root is a `/v1` URL too: `https://api.anthropic.com/v1`)
 * - `google`: `<baseURL>/models/<model>:generateContent` resolves to
 *   `.../google/models/<model>:generateContent`
 *
 * The FlyMy.AI LLM gateway accepts each provider SDK's native auth header (`Authorization: Bearer`,
 * `x-api-key`, `x-goog-api-key`), so no duplicate custom header is added.
 */
export function getFlyMyAIGatewayConfig(input: GatewayConfigInput): FlyMyAIGatewayConfig {
  if (!input.apiKey || input.apiKey.trim().length === 0) {
    throw new FlyMyAIError("Gateway config requires a non-empty apiKey.");
  }
  const endpointId = input.endpointId.trim().replace(/^\/+|\/+$/g, "");
  const parts = endpointId.split("/");
  if (
    !ENDPOINT_ID_PATTERN.test(endpointId) ||
    parts.length !== 2 ||
    parts[0] === "." ||
    parts[0] === ".." ||
    parts[1] === "." ||
    parts[1] === ".."
  ) {
    throw new FlyMyAIError(
      `Invalid endpointId "${endpointId}". Expected "<owner>/<model>", e.g. "flymyai/claude-haiku-5-5".`,
    );
  }
  const root = (input.gatewayBaseUrl ?? DEFAULT_GATEWAY_BASE_URL).trim().replace(/\/+$/, "");
  const suffix =
    input.protocol === "openai"
      ? "openai/v1"
      : input.protocol === "anthropic"
        ? "anthropic/v1"
        : "google";

  const key = input.apiKey.trim();
  return {
    baseURL: `${root}/api/v1/${endpointId}/${suffix}`,
    apiKey: key,
  };
}

/**
 * Parses the exact per-request USD charge header (`x-flymy-cost-usd`) returned by FlyMy.AI
 * LLM pass-through endpoints.
 */
export function parseFlyMyCostHeader(
  headers: Headers | Record<string, string | string[] | undefined>,
): number | null {
  let raw: string | null | undefined;
  if (headers instanceof Headers) {
    raw = headers.get("x-flymy-cost-usd");
  } else {
    const val = headers["x-flymy-cost-usd"] ?? headers["X-FlyMy-Cost-Usd"];
    raw = Array.isArray(val) ? val[0] : val;
  }
  if (!raw) {
    return null;
  }
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
