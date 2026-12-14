# `@flymyai/ai-sdk`

Vercel AI SDK adapters (`flymyaiInstantTools` for v4, v5, and v6; `createFlyMyAINextHandler` for Next.js App Router + AI SDK v5/v6 `useChat`) and 0%-markup Model Gateway pass-through config (`getFlyMyAIGatewayConfig`) for FlyMy.AI.
Depends only on `@flymyai/sdk` (as a peer dependency), with zero third-party runtime dependencies.

## Installation

```bash
npm install @flymyai/sdk @flymyai/ai-sdk
```

## 1. Zero-Key Instant MCP Tools in Vercel AI SDK

`flymyaiInstantTools()` returns `Symbol.for("vercel.ai.schema")`-tagged tool definitions compatible with Vercel AI SDK `generateText` / `streamText` across v4, v5, and v6, forwarding `abortSignal` cleanly to the underlying HTTP request.

```ts
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";
import { FlyMyAI } from "@flymyai/sdk";
import { flymyaiInstantTools } from "@flymyai/ai-sdk";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });
const tools = flymyaiInstantTools(flymy, [
  "keenable_search",
  "firecrawl_scrape",
  "dataforseo_serp",
  "elevenlabs_tts",
]);

const result = await generateText({
  model: openai("gpt-5-mini"),
  prompt: "Scrape https://linear.app/pricing and summarize the plans.",
  tools,
});
```

## 2. Multi-Tenant Next.js App Router Handler (`@flymyai/ai-sdk/next`)

> **Security**: Always resolve `getExternalUserId` from a **verified server-side session or JWT** (NextAuth `auth()`, Clerk `auth()`, signed session cookie). Never read it from a visitor-controlled header such as `x-customer-id` or the request body.

```ts
// app/api/agent/route.ts
import { auth } from "@/auth";
import { FlyMyAI } from "@flymyai/sdk";
import { createFlyMyAINextHandler } from "@flymyai/ai-sdk/next";

const flymy = new FlyMyAI({ apiKey: process.env.FLYMYAI_API_KEY! });

export const POST = createFlyMyAINextHandler({
  client: flymy,
  deploymentId: process.env.FLYMYAI_DEPLOYMENT_ID!,
  getExternalUserId: async () => {
    const session = await auth();
    return session?.user?.id ?? null;
  },
  // Allowlist visitor input explicitly into deployment variables
  // (works with both Vercel AI SDK useChat `messages` arrays and direct `{ prompt }` JSON).
  mapVariables: (body) => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages]
      .reverse()
      .find((m) => m && typeof m === "object" && (m as Record<string, unknown>).role === "user") as
      | Record<string, unknown>
      | undefined;
    const textFromParts = Array.isArray(lastUser?.parts)
      ? lastUser.parts
          .filter((p) => p && typeof p === "object" && (p as Record<string, unknown>).type === "text")
          .map((p) => String((p as Record<string, unknown>).text ?? ""))
          .join("")
      : undefined;
    const prompt =
      textFromParts ??
      (typeof lastUser?.content === "string"
        ? lastUser.content
        : typeof body.prompt === "string"
          ? body.prompt
          : "");
    return { prompt };
  },
  // Optional: enforce Origin allowlist (fail-closed if configured with invalid/empty entries)
  allowedOrigins: [process.env.NEXT_PUBLIC_APP_URL],
  // includePrices defaults to false so your cost basis is not exposed to end users
  includePrices: false,
});
```

Client usage with Vercel AI SDK v5/v6 `useChat` (the handler detects `useChat` payloads carrying `messages`/`trigger` and streams UI Message Stream v1 automatically without requiring custom transport headers; pass `stream: false` or `Accept: application/json` to force JSON):

```tsx
"use client";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

const { messages, sendMessage } = useChat({
  transport: new DefaultChatTransport({ api: "/api/agent" }),
});
```

Built-in protections on `createFlyMyAINextHandler` and `createFlyMyAIConnectHandler`:
- **Fail-closed auth & Origin allowlist**: returns HTTP `401` when `getExternalUserId` returns `null` or blank, and fails closed with HTTP `403` if `allowedOrigins` is configured with no valid `http://`/`https://` origins or with an unparsable entry.
- **CSRF defense**: requires `Content-Type: application/json` (`415` otherwise), rejects `Sec-Fetch-Site: cross-site` (`403`), and validates `Origin` against normalized `allowedOrigins`.
- **Tenant isolation**: namespaces visitor `Idempotency-Key` values under `externalUserId` via SHA-256, ignores visitor-supplied `resource_set_id` (use server-side `getResourceSet` instead), and sanitizes upstream errors by default (`exposeErrorDetails: false`).
- **Auto OAuth connect check**: inspects `connection_required` on active-version slots only (with fallback from staged-release run `400` errors) and returns hosted connect-session URLs (as JSON or as a Vercel AI SDK UI Stream v1 `data-flymy-connect-required` frame when streaming).
- **UI Message Stream v1 (AI SDK v5/v6)**: streams automatically for `useChat` requests, `stream: true`, or `Accept: text/event-stream`. Note that the current backend run API completes via polling before the UI stream emits chunks.

## 3. 0%-Markup Model Gateway Pass-Through

```ts
import { createAnthropic } from "@ai-sdk/anthropic";
import { getFlyMyAIGatewayConfig } from "@flymyai/ai-sdk";

const anthropic = createAnthropic(
  getFlyMyAIGatewayConfig({
    apiKey: process.env.FLYMYAI_API_KEY!,
    endpointId: "flymyai/claude-haiku-5-5",
    protocol: "anthropic",
  }),
);
```
