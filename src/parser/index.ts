import type {
  ParseSSEJsonOptions,
  SSEEvent,
  SSEEventInput,
  SSEJsonEvent,
  SSEParser,
  SSEParserCallbacks,
  SSEParserLimits,
} from '../types.js';

const CR = 0x0d;
const LF = 0x0a;

const DEFAULT_MAX_LINE_LENGTH = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_DATA_FIELDS = 100_000;
const DEFAULT_MAX_EVENT_SIZE = 16 * 1024 * 1024; // 16 MiB

function assertValidLastEventId(id: string): void {
  if (id.includes('\r') || id.includes('\n')) {
    throw new Error('SSE "id" field cannot contain CR or LF characters.');
  }
  if (id.includes('\0')) {
    throw new Error('SSE "id" field cannot contain U+0000 NULL.');
  }
}

/**
 * Creates an incremental, spec-compliant WHATWG HTML 9.2.6 Server-Sent Events parser.
 *
 * Security & performance guarantees:
 * - Strict O(N) linear parsing via fragment-array line buffering (avoids O(N²) string concat
 *   on large multi-chunk frames)
 * - Configurable memory bounds (`maxLineLength`, `maxDataFields`, `maxEventSize`) to defend
 *   against unbounded line/field memory exhaustion (CVE-2026-109924 class DoS)
 * - Strictly separates WHATWG `lastEventIdBuffer` from committed `lastEventId` so unterminated
 *   EOF frames never advance `Last-Event-ID` prematurely
 */
export function createSSEParser(callbacks: SSEParserCallbacks): SSEParser {
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  const maxLineLength = callbacks.limits?.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  const maxDataFields = callbacks.limits?.maxDataFields ?? DEFAULT_MAX_DATA_FIELDS;
  const maxEventSize = callbacks.limits?.maxEventSize ?? DEFAULT_MAX_EVENT_SIZE;

  let initialId = '';
  if (callbacks.initialLastEventId !== undefined && callbacks.initialLastEventId.length > 0) {
    assertValidLastEventId(callbacks.initialLastEventId);
    initialId = callbacks.initialLastEventId;
  }

  let isFirstChunk = true;
  let lineChunks: string[] = [];
  let lineLength = 0;
  let trailingCR = false;

  let eventType = '';
  let dataLines: string[] = [];
  let eventDataSize = 0;
  let hasData = false;
  // WHATWG 9.2.6: `id:` writes to the lastEventIdBuffer; lastEventId is only committed on blank line.
  let lastEventIdBuffer = initialId;
  let lastEventId = initialId;
  let pendingRetry: number | undefined;

  function appendLineFragment(fragment: string): void {
    if (fragment.length === 0) return;
    lineLength += fragment.length;
    if (lineLength > maxLineLength) {
      throw new RangeError(
        `SSE line length exceeded limit of ${maxLineLength} characters.`
      );
    }
    lineChunks.push(fragment);
  }

  function consumeLineBuffer(): string {
    if (lineChunks.length === 0) return '';
    const line = lineChunks.length === 1 ? lineChunks[0]! : lineChunks.join('');
    lineChunks = [];
    lineLength = 0;
    return line;
  }

  function dispatchEvent(): void {
    // WHATWG 9.2.6 Step 1: commit lastEventIdBuffer even if data buffer is empty
    lastEventId = lastEventIdBuffer;

    if (!hasData) {
      eventType = '';
      pendingRetry = undefined;
      return;
    }

    const event: SSEEvent = {
      event: eventType || 'message',
      data: dataLines.join('\n'),
      id: lastEventId,
      ...(pendingRetry !== undefined ? { retry: pendingRetry } : {}),
    };

    eventType = '';
    dataLines = [];
    eventDataSize = 0;
    hasData = false;
    pendingRetry = undefined;

    callbacks.onEvent(event);
  }

  function processLine(line: string): void {
    if (line.length === 0) {
      dispatchEvent();
      return;
    }

    if (line.charCodeAt(0) === 0x3a) {
      const commentText = line.startsWith(': ') ? line.slice(2) : line.slice(1);
      callbacks.onComment?.(commentText);
      return;
    }

    const colonIndex = line.indexOf(':');
    let field: string;
    let value: string;

    if (colonIndex === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.length > 0 && value.charCodeAt(0) === 0x20) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case 'event':
        eventType = value;
        break;
      case 'data':
        if (dataLines.length >= maxDataFields) {
          throw new RangeError(
            `SSE event exceeded maximum of ${maxDataFields} data fields without a blank-line terminator.`
          );
        }
        eventDataSize += value.length + (dataLines.length > 0 ? 1 : 0);
        if (eventDataSize > maxEventSize) {
          throw new RangeError(
            `SSE event payload exceeded limit of ${maxEventSize} characters.`
          );
        }
        dataLines.push(value);
        hasData = true;
        break;
      case 'id':
        // WHATWG spec: ignore id field if it contains U+0000 NULL
        if (!value.includes('\0')) {
          lastEventIdBuffer = value;
        }
        break;
      case 'retry':
        // WHATWG spec: only ASCII digits are valid
        if (/^[0-9]+$/.test(value)) {
          const parsed = Number.parseInt(value, 10);
          if (Number.isSafeInteger(parsed)) {
            pendingRetry = parsed;
            callbacks.onRetry?.(parsed);
          }
        }
        break;
      default:
        // Unknown fields are ignored per WHATWG spec
        break;
    }
  }

  function processText(text: string): void {
    if (text.length === 0) return;

    let input = text;
    if (isFirstChunk) {
      isFirstChunk = false;
      if (input.charCodeAt(0) === 0xfeff) {
        input = input.slice(1);
      }
    }

    let start = 0;
    for (let i = 0; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (trailingCR) {
        trailingCR = false;
        if (code === LF) {
          start = i + 1;
          continue;
        }
      }

      if (code === CR || code === LF) {
        let line: string;
        if (lineChunks.length === 0) {
          line = input.slice(start, i);
          if (line.length > maxLineLength) {
            throw new RangeError(
              `SSE line length exceeded limit of ${maxLineLength} characters.`
            );
          }
        } else {
          appendLineFragment(input.slice(start, i));
          line = consumeLineBuffer();
        }
        processLine(line);

        if (code === CR) {
          if (i + 1 < input.length) {
            if (input.charCodeAt(i + 1) === LF) {
              i++;
            }
          } else {
            trailingCR = true;
          }
        }
        start = i + 1;
      }
    }

    if (start < input.length) {
      appendLineFragment(input.slice(start));
    }
  }

  return {
    feed(chunk: string | Uint8Array): void {
      if (typeof chunk === 'string') {
        processText(chunk);
      } else {
        const decoded = decoder.decode(chunk, { stream: true });
        processText(decoded);
      }
    },

    flush(): void {
      const tail = decoder.decode();
      if (tail.length > 0) {
        processText(tail);
      }
      if (lineChunks.length > 0) {
        processLine(consumeLineBuffer());
      }
      // Per WHATWG spec, an unterminated event without a trailing blank line is NOT dispatched
      // and its pending id buffer does NOT overwrite lastEventId.
    },

    reset(): void {
      isFirstChunk = true;
      lineChunks = [];
      lineLength = 0;
      trailingCR = false;
      eventType = '';
      dataLines = [];
      eventDataSize = 0;
      hasData = false;
      lastEventIdBuffer = '';
      lastEventId = '';
      pendingRetry = undefined;
    },

    get lastEventId(): string {
      return lastEventId;
    },
  };
}

/**
 * Synchronously parses a complete SSE string into an array of SSEEvent objects.
 */
export function parseSSEText(
  input: string,
  limits?: SSEParserLimits
): { events: SSEEvent[]; comments: string[] } {
  const events: SSEEvent[] = [];
  const comments: string[] = [];
  const parser = createSSEParser({
    onEvent: (event) => events.push(event),
    onComment: (comment) => comments.push(comment),
    ...(limits ? { limits } : {}),
  });
  parser.feed(input);
  parser.flush();
  return { events, comments };
}

/**
 * Async generator that consumes any Web ReadableStream (e.g. fetch response.body)
 * and yields spec-compliant SSEEvent objects.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array | string>,
  limits?: SSEParserLimits
): AsyncGenerator<SSEEvent, void, undefined> {
  const queue: SSEEvent[] = [];
  const parser = createSSEParser({
    onEvent: (event) => queue.push(event),
    ...(limits ? { limits } : {}),
  });

  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.feed(value);
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }
    parser.flush();
    while (queue.length > 0) {
      yield queue.shift()!;
    }
  } finally {
    reader.releaseLock();
  }
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array | string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ReadableStream).getReader === 'function'
  );
}

/**
 * Typed JSON async generator over any SSE source (`ReadableStream` from `fetch` OR
 * `AsyncIterable<SSEEvent>` from `connectSSE()` / `parseSSEStream()`).
 * Automatically skips empty priming frames and `[DONE]` sentinels by default.
 */
export async function* parseSSEJson<T = unknown>(
  source: ReadableStream<Uint8Array | string> | AsyncIterable<SSEEvent>,
  options: ParseSSEJsonOptions = {}
): AsyncGenerator<SSEJsonEvent<T>, void, undefined> {
  const skipEmpty = options.skipEmpty ?? true;
  const sentinels = new Set(options.sentinels ?? ['[DONE]']);
  const eventsIterable = isReadableStream(source)
    ? parseSSEStream(source, options.limits)
    : source;

  for await (const raw of eventsIterable) {
    const trimmed = raw.data.trim();
    if (skipEmpty && trimmed.length === 0) {
      continue;
    }
    if (sentinels.has(trimmed)) {
      continue;
    }

    try {
      const parsed = JSON.parse(raw.data) as T;
      yield {
        raw,
        event: raw.event,
        id: raw.id,
        data: parsed,
      };
    } catch (err) {
      if (options.onInvalidJson) {
        options.onInvalidJson(err as Error, raw);
      } else {
        throw err;
      }
    }
  }
}

/**
 * Creates a Web TransformStream that converts raw UTF-8 bytes or strings into SSEEvent objects.
 * Compatible with Node 20+, Bun, Deno, Cloudflare Workers, and Next.js Edge.
 */
export function createSSETransformStream(
  limits?: SSEParserLimits
): TransformStream<Uint8Array | string, SSEEvent> {
  let parser: SSEParser | undefined;

  return new TransformStream<Uint8Array | string, SSEEvent>({
    start(controller) {
      parser = createSSEParser({
        onEvent: (event) => controller.enqueue(event),
        ...(limits ? { limits } : {}),
      });
    },
    transform(chunk) {
      parser?.feed(chunk);
    },
    flush() {
      parser?.flush();
    },
  });
}

function assertSingleLine(fieldName: string, value: string): void {
  if (value.includes('\r') || value.includes('\n')) {
    throw new Error(`SSE "${fieldName}" field cannot contain CR or LF characters.`);
  }
}

/**
 * Encodes a single SSE event into a spec-compliant wire frame terminated by a blank line.
 */
export function encodeSSEEvent(event: SSEEventInput, lineEnding: '\n' | '\r\n' = '\n'): string {
  const lines: string[] = [];

  if (event.comment !== undefined) {
    for (const commentLine of event.comment.split(/\r\n|\r|\n/)) {
      lines.push(`: ${commentLine}`);
    }
  }

  if (event.id !== undefined) {
    assertValidLastEventId(event.id);
    lines.push(`id: ${event.id}`);
  }

  if (event.event !== undefined && event.event !== 'message') {
    assertSingleLine('event', event.event);
    lines.push(`event: ${event.event}`);
  }

  if (event.retry !== undefined) {
    if (!Number.isInteger(event.retry) || event.retry < 0) {
      throw new Error('SSE "retry" field must be a non-negative integer.');
    }
    lines.push(`retry: ${event.retry}`);
  }

  const dataLines = event.data.split(/\r\n|\r|\n/);
  for (const dataLine of dataLines) {
    lines.push(`data: ${dataLine}`);
  }

  return lines.join(lineEnding) + lineEnding + lineEnding;
}

/**
 * Encodes an array or iterable of SSE events into a single UTF-8 wire string.
 */
export function encodeSSEStream(
  events: Iterable<SSEEventInput>,
  lineEnding: '\n' | '\r\n' = '\n'
): string {
  let out = '';
  for (const event of events) {
    out += encodeSSEEvent(event, lineEnding);
  }
  return out;
}
