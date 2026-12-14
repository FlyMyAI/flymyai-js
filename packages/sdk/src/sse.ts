import { FlyMyAIError, FlyMyAISSEParseError, redactSecrets } from "./errors.js";

const MAX_PARSE_ERROR_PREVIEW_CHARS = 200;

export interface SseIdleHooks {
  /** Called immediately before yielding an event to the consumer so slow consumers are not treated as server idle. */
  pause?: (() => void) | undefined;
  /** Called immediately after the consumer resumes iteration to re-arm the server idle timer. */
  resume?: (() => void) | undefined;
}

/**
 * Zero-dependency linear-time WHATWG Server-Sent Events parser for UTF-8 JSON data streams.
 * - Preserves multi-byte UTF-8 sequences split across chunks
 * - Scans each byte once via incremental scanOffset (O(n) even on multi-MB frames)
 * - Follows WHATWG EOF semantics: unterminated trailing data without a blank line is not dispatched
 * - Cancels the underlying reader cleanly on early break or AbortSignal abort
 */
export async function* parseJsonSseStream(
  response: Response,
  signal?: AbortSignal,
  onChunk?: () => void,
  idleHooks?: SseIdleHooks,
): AsyncGenerator<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new FlyMyAIError("Failed to read response stream.");
  }

  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let scanOffset = 0;
  let dataLines: string[] = [];
  let finished = false;

  const onAbort = (): void => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => undefined);
      reader.releaseLock();
      throw signal.reason ?? new FlyMyAIError("Request aborted");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const parseDispatchedEvent = (): unknown => {
    const raw = dataLines.join("\n");
    dataLines = [];
    try {
      return JSON.parse(raw) as unknown;
    } catch (cause) {
      const preview =
        raw.length > MAX_PARSE_ERROR_PREVIEW_CHARS
          ? `${raw.slice(0, MAX_PARSE_ERROR_PREVIEW_CHARS)}...(truncated)`
          : raw;
      throw new FlyMyAISSEParseError(
        `Failed to parse SSE data: ${redactSecrets(preview)}`,
        { cause },
      );
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new FlyMyAIError("Request aborted");
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new FlyMyAIError("Request aborted");
      }
      if (!done && value && value.byteLength > 0) {
        onChunk?.();
      }

      const chunk = done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      if (chunk.length > 0) {
        buffer += chunk;
      }

      let lineStart = 0;
      let i = scanOffset;
      while (i < buffer.length) {
        const ch = buffer.charCodeAt(i);
        if (ch !== 10 && ch !== 13) {
          i += 1;
          continue;
        }
        // Defer a trailing \r until next chunk so \r\n is treated as one newline.
        if (ch === 13 && i === buffer.length - 1 && !done) {
          break;
        }
        const line = buffer.slice(lineStart, i);
        const skip = ch === 13 && i + 1 < buffer.length && buffer.charCodeAt(i + 1) === 10 ? 2 : 1;
        i += skip;
        lineStart = i;

        if (line.length === 0) {
          if (dataLines.length > 0) {
            const dispatched = parseDispatchedEvent();
            idleHooks?.pause?.();
            yield dispatched;
            idleHooks?.resume?.();
          }
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("data:")) {
          const rest = line.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
        }
      }

      if (lineStart > 0) {
        buffer = buffer.slice(lineStart);
        scanOffset = i - lineStart;
      } else {
        scanOffset = i;
      }

      if (done) {
        // Per WHATWG EventSource spec, an event is only dispatched on a blank line;
        // any unterminated trailing line or unflushed dataLines at EOF is discarded.
        finished = true;
        return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
