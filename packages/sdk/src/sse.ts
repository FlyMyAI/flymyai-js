import { FlyMyAIError, FlyMyAISSEParseError } from "./errors.js";

/**
 * Zero-dependency WHATWG Server-Sent Events parser for UTF-8 JSON data streams.
 * Preserves multi-byte UTF-8 sequences split across chunks and cancels the
 * underlying stream reader cleanly if the consumer stops early.
 */
export async function* parseJsonSseStream(response: Response): AsyncGenerator<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new FlyMyAIError("Failed to read response stream.");
  }

  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines: string[] = [];
  let finished = false;

  const parseDispatchedEvent = (): unknown => {
    const raw = dataLines.join("\n");
    dataLines = [];
    try {
      return JSON.parse(raw) as unknown;
    } catch (cause) {
      throw new FlyMyAISSEParseError(`Failed to parse SSE data: ${raw}`, { cause });
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      const chunk = done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      if (chunk.length > 0) {
        buffer += chunk;
      }

      // Normalize \r\n and standalone \r (wait if trailing \r might precede \n).
      let cursor = 0;
      while (cursor < buffer.length) {
        const lf = buffer.indexOf("\n", cursor);
        const cr = buffer.indexOf("\r", cursor);
        let nl = -1;
        let skip = 1;
        if (cr !== -1 && (lf === -1 || cr < lf)) {
          if (cr === buffer.length - 1 && !done) {
            break;
          }
          nl = cr;
          skip = buffer[cr + 1] === "\n" ? 2 : 1;
        } else if (lf !== -1) {
          nl = lf;
        } else {
          break;
        }

        const line = buffer.slice(cursor, nl);
        cursor = nl + skip;

        if (line.length === 0) {
          if (dataLines.length > 0) {
            yield parseDispatchedEvent();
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
      buffer = buffer.slice(cursor);

      if (done) {
        if (buffer.length > 0 && buffer.startsWith("data:")) {
          const rest = buffer.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
          buffer = "";
        }
        if (dataLines.length > 0) {
          yield parseDispatchedEvent();
        }
        finished = true;
        return;
      }
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
