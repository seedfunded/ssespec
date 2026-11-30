import type { SSEEvent, SSEEventInput, SSEParser, SSEParserCallbacks } from '../types.js';

const CR = 0x0d;
const LF = 0x0a;

/**
 * Creates an incremental, spec-compliant WHATWG HTML 9.2.6 Server-Sent Events parser.
 *
 * Handles:
 * - Arbitrary chunk boundaries (including 1-byte chunks and split multi-byte UTF-8 characters)
 * - \r\n, \r, and \n line endings
 * - Leading UTF-8 BOM (U+FEFF) stripping
 * - Single leading U+0020 space removal after field colon
 * - Multi-line `data:` concatenation with `\n`
 * - `id:` persistence and rejection of values containing U+0000 NULL
 * - `retry:` strict ASCII-digit validation
 * - `:comment` lines
 */
export function createSSEParser(callbacks: SSEParserCallbacks): SSEParser {
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

  let isFirstChunk = true;
  let lineBuffer = '';
  let trailingCR = false;

  let eventType = '';
  let dataLines: string[] = [];
  let hasData = false;
  let lastEventId = '';
  let pendingRetry: number | undefined;

  function dispatchEvent(): void {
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
      // Comment line starting with ':'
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
        dataLines.push(value);
        hasData = true;
        break;
      case 'id':
        // WHATWG spec: ignore id field if it contains U+0000 NULL
        if (!value.includes('\0')) {
          lastEventId = value;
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
        lineBuffer += input.slice(start, i);
        processLine(lineBuffer);
        lineBuffer = '';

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
      lineBuffer += input.slice(start);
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
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = '';
      }
      // Note: Per WHATWG spec, an unterminated event without trailing blank line is NOT dispatched,
      // so we intentionally leave pending state unless a blank line terminates the event.
    },

    reset(): void {
      isFirstChunk = true;
      lineBuffer = '';
      trailingCR = false;
      eventType = '';
      dataLines = [];
      hasData = false;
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
export function parseSSEText(input: string): { events: SSEEvent[]; comments: string[] } {
  const events: SSEEvent[] = [];
  const comments: string[] = [];
  const parser = createSSEParser({
    onEvent: (event) => events.push(event),
    onComment: (comment) => comments.push(comment),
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
  stream: ReadableStream<Uint8Array | string>
): AsyncGenerator<SSEEvent, void, undefined> {
  const queue: SSEEvent[] = [];
  const parser = createSSEParser({
    onEvent: (event) => queue.push(event),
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

/**
 * Creates a Web TransformStream that converts raw UTF-8 bytes or strings into SSEEvent objects.
 * Compatible with Node 20+, Bun, Deno, Cloudflare Workers, and Next.js Edge.
 */
export function createSSETransformStream(): TransformStream<Uint8Array | string, SSEEvent> {
  let parser: SSEParser | undefined;

  return new TransformStream<Uint8Array | string, SSEEvent>({
    start(controller) {
      parser = createSSEParser({
        onEvent: (event) => controller.enqueue(event),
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
    assertSingleLine('id', event.id);
    if (event.id.includes('\0')) {
      throw new Error('SSE "id" field cannot contain U+0000 NULL.');
    }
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
