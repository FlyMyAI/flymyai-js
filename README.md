# FlyMyAI SDK (`flymyai-js-client` & TypeScript Monorepo)

> **Looking for Serverless Agents, Instant MCP tools, or Vercel AI SDK / Next.js adapters?**
> This repository also contains the modular workspace packages:
> - [`@flymyai/sdk`](./packages/sdk/README.md) - Zero-dependency TypeScript SDK for Agents, Deployments, Compilations, Instant MCP tools, and Model Predictions.
> - [`@flymyai/ai-sdk`](./packages/ai-sdk/README.md) - Vercel AI SDK (v4/v5/v6), Next.js App Router (`@flymyai/ai-sdk/next`), and 0%-markup Model Gateway pass-through helpers.
>
> The root package documented below is **`flymyai-js-client`** (`0.3.0`), preserved unchanged for existing consumers.

---

This repository contains the FlyMyAI SDK, a TypeScript library for interacting with the FlyMyAI API. It provides functionality for making predictions and streaming responses.

## Installation

To install the SDK, use npm or yarn:

```bash
npm install flymyai-js-client
```

or

```bash
yarn add flymyai-js-client
```

## Usage

### Initialization

To use the FlyMyAI SDK, you need to initialize it with your API key.

```typescript
import { FlyMyAI } from "flymyai-js-client";

const client = new FlyMyAI({ apiKey: "YOUR_API_KEY" });
```

### Making Predictions

You can make predictions by calling the `predict` method. Here's an example:

```typescript
const payload = {
  prompt: "Funny cat with stupid dog",
  height: 1024,
  width: 1024,
  num_inference_steps: 26,
  guidance_scale: "0",
  seed: 1654,
  negative_prompt: "0",
};

const model = "flymyai/HiDream-I1-dev";
const apiKey = process.env.FLYMYAI_API_KEY || "";

const client = new FlyMyAI({ apiKey });

try {
  const result = await client.predict(payload, model);
  console.log("Prediction result:", result.output_data["sample"][0]);
} catch (error) {
  console.error("Error making prediction:", error);
}
```

### Streaming Predictions

If you want to stream predictions, you can use the `stream` method. Here's how:

```typescript
const payload = {
  i_prompt:
    "An astronaut riding a rainbow unicorn, cinematic, dramatic, photorealistic",
  i_negative_prompt: "Dark colors, gloomy atmosphere, horror",
};

const model = "flymyai/SDTurboFMAAceleratedH100";

async function streamPredictions() {
  try {
    for await (const result of client.stream(payload, model)) {
      console.log(
        "Streaming result:",
        (result.output_data?.output || [])[0] || ""
      );
    }
  } catch (error) {
    console.error("Error during streaming:", error);
  }
}

streamPredictions();
```

### Retries and broken streams

Since 0.3.0 the client sends a request again the way the official OpenAI and Anthropic
SDKs do:

- Only before the answer started: a connection error or timeout before the response
  headers, or a status that allows it: 408, 409, 429 and every status from 500
  (`maxRetries` extra attempts, default 2). A 400, 401, 404 or 422 is never re-sent.
- The server decides when it says so: `x-should-retry: true|false` wins over the status,
  and a JSON error body with `"retry_safe": false` stops it.
- The wait honours `retry-after-ms` / `retry-after` up to two minutes, otherwise
  exponential backoff from 0.5 s to 8 s with jitter. An attempt that times out
  (`timeout`, default 600000 ms to the response headers) is aborted before the next one
  starts, so two copies of a request never run at once.
- A stream that has delivered an event is never sent again: the model may still be
  running, and a second run would repeat the answer and its cost. A broken connection
  throws `FlyMyAIStreamInterrupted` (`eventsReceived`), and an error event inside the
  stream throws `FlyMyAIStreamError` (`data`); a status error throws `FlyMyAIAPIError`
  (`status`, `body`, `headers`). All are `FlyMyAIError`s.
- `asyncPredict(payload, model, { idempotencyKey })` sends one `Idempotency-Key` on every
  attempt (yours, or one made for the call), so a submit sent again after a lost answer
  replays the first job instead of starting a second paid one.

```typescript
import { FlyMyAI, FlyMyAIStreamInterrupted } from "flymyai-js-client";

const client = new FlyMyAI({ apiKey: "YOUR_API_KEY", maxRetries: 2 });
try {
  for await (const result of client.stream<any>(payload, model)) {
    console.log(result.output_data?.output?.[0] ?? "");
  }
} catch (error) {
  if (error instanceof FlyMyAIStreamInterrupted) {
    // Part of the answer arrived; retry the whole call yourself if a second run is fine.
    console.error(`cut after ${error.eventsReceived} events`);
  } else {
    throw error;
  }
}
```

### Long-Running Predictions with Polling

For operations requiring extended processing time, use `predictAsync` with polling:

```typescript
const client = new FlyMyAI({
  apiKey: "YOUR_API_KEY",
});

const model = "flymyai/flux-schnell-lora";
const payload = {
  prompt: "a robotic funny cat with robotic stupid dog",
  height: 1024,
  width: 1024,
  num_inference_steps: 4,
  guidance_scale: "0",
  seed: 1654,
  lora_url:
    "https://civitai.com/api/download/models/730973?type=Model&format=SafeTensor",
  lora_scale: "0.9",
};

try {
  const result = await client.predictAsync(payload, model, {
    interval: 3000, // Poll every 3 seconds
    signal: AbortSignal.timeout(3_600_000), // 1 hour timeout
  });
  console.log(
    "Prediction URL:",
    result.inference_responses[0].response.sample[0].url
  );
} catch (error) {
  if (error instanceof FlyMyAIError) {
    console.error("Prediction failed:", error.message);
  }
}
```

### Waiting for all requests to be completed

```typescript
import { FlyMyAI, AsyncPredictionResult } from "flymyai-js-client";

async function main() {
  const apiKey = process.env.FLYMYAI_API_KEY!;
  const model = "flymyai/model-name";
  const client = new FlyMyAI({ apiKey });

  const payloads: Array<Record<string, any>> = Array.from(
    { length: 9 },
    () => ({
      prompt: "a robotic funny cat with robotic stupid dog",
      height: 1024,
      width: 1024,
      num_inference_steps: 4,
      guidance_scale: "0",
      seed: 1654,
      lora_url:
        "https://civitai.com/api/download/models/730973?type=Model&format=SafeTensor",
      lora_scale: "0.9",
    })
  );

  try {
    const results = await Promise.all(
      payloads.map((payload) =>
        client.predictAsync<AsyncPredictionResult>(payload, model, {
          interval: 3000,
          signal: AbortSignal.timeout(36_000_000),
        })
      )
    );

    for (const result of results) {
      const url = result.inference_responses?.[0]?.response?.sample?.[0]?.url;
      if (url) {
        console.log(url);
      }
    }
  } catch (error) {
    console.error("Error processing predictions:", error);
  }
}

main().catch(console.error);
```

### Separately getting `predict_id` and the result of generation

Get `predict_id`:

```typescript
try {
  // Start the async prediction and get the prediction ID
  const predictionId = await client.asyncPredict(payload, model);
  console.log("Async prediction started. Prediction ID:", predictionId);
} catch (error) {
  if (error instanceof FlyMyAIError) {
    console.error("Failed to start async prediction:", error.message);
  } else {
    console.error("Unknown error:", error);
  }
}
```

Retrieve the final results when ready:

```typescript
try {
  const result = await client.checkAsyncResult(model, storedPredictionId);

  if (result.status === "pending") {
    console.log("Prediction is still processing");
  } else {
    console.log(
      "Final prediction result:",
      result.inference_responses[0].response.sample[0].url
    );
  }
} catch (error) {
  console.error("Error checking prediction status:", error);
}
```

### Error Handling

If an error occurs, a `FlyMyAIError` will be thrown:

```typescript
try {
  const response = await flyMyAI.predict(payload, model);
} catch (error) {
  if (error instanceof FlyMyAIError) {
    console.error("FlyMyAI error:", error.message);
  } else {
    console.error("Unknown error:", error);
  }
}
```

---

## Monorepo Development

```bash
npm install
npm run build   # builds legacy flymyai-js-client (rollup)
npm test        # runs legacy Jest tests + workspace tsc, typecheck, lint, unit, OpenAPI contract, negative-control and perf tests
```
