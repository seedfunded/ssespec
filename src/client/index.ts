import { createSSEParser } from '../parser/index.js';
import type { ConnectSSEOptions, SSEEvent } from '../types.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return undefined;
}

class IdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`SSE stream idle timeout after ${ms}ms with no incoming bytes`);
    this.name = 'IdleTimeoutError';
  }
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs?: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!idleTimeoutMs || idleTimeoutMs <= 0) {
    return reader.read();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new IdleTimeoutError(idleTimeoutMs)), idleTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Resilient, zero-dependency `fetch`-based SSE client (runs in Node 20+, Bun, Deno,
 * Cloudflare Workers, and Browsers).
 *
 * Unlike native `EventSource`, `connectSSE` supports:
 * - `POST` requests, JSON bodies, custom `Authorization` headers, and `AbortSignal`
 * - `idleTimeoutMs` zombie/stalled-stream watchdog with automatic `Last-Event-ID` reconnect
 * - `onOpen(response)` hook and automatic `Content-Type: text/event-stream` validation
 * - Automatic `Last-Event-ID` tracking & reconnection on premature stream termination
 * - Server-driven `retry:` interval updates (per WHATWG 9.2.6) + `Retry-After` on 429/503
 * - Automatic `HTTP 204 No Content` stop-reconnecting semantics (per WHATWG 9.2.6)
 * - Automatic `Mcp-Session-Id` header capture and forwarding on reconnects
 * - Logical stream termination via `stopOn(event)` (e.g. OpenAI `[DONE]`, Anthropic `message_stop`)
 */
export async function* connectSSE(
  url: string,
  options: ConnectSSEOptions = {}
): AsyncGenerator<SSEEvent, void, undefined> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const method = options.method ?? 'GET';
  const maxRetries = options.maxRetries ?? 5;
  const maxRetryMs = options.maxRetryMs ?? 30000;
  const validateContentType = options.validateContentType ?? true;
  const idleTimeoutMs = options.idleTimeoutMs;
  let serverRetryMs = options.initialRetryMs ?? 1000;
  let lastEventId = options.lastEventId ?? '';
  let mcpSessionId: string | undefined;
  let attempt = 0;

  if (lastEventId.includes('\r') || lastEventId.includes('\n') || lastEventId.includes('\0')) {
    throw new Error('SSE "lastEventId" option cannot contain CR, LF, or NULL characters.');
  }

  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      ...options.headers,
    };

    if (lastEventId.length > 0) {
      headers['Last-Event-ID'] = lastEventId;
    }
    if (mcpSessionId && !headers['Mcp-Session-Id'] && !headers['mcp-session-id']) {
      headers['Mcp-Session-Id'] = mcpSessionId;
    }

    let shouldReconnect = false;
    let reconnectReason = 'stream-ended';
    let retryAfterMs: number | undefined;

    const attemptController = new AbortController();
    const forwardAbort = () => attemptController.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', forwardAbort, { once: true });

    try {
      const res = await fetchFn(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: options.body as BodyInit } : {}),
        signal: attemptController.signal,
      });

      await options.onOpen?.(res);

      const headerSessionId = res.headers.get('mcp-session-id');
      if (headerSessionId && headerSessionId !== mcpSessionId) {
        mcpSessionId = headerSessionId;
        options.onSessionId?.(headerSessionId);
      }

      // WHATWG 9.2.6: HTTP 204 tells the client to stop reconnecting
      if (res.status === 204) {
        return;
      }

      if (!res.ok) {
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw new Error(`SSE connection failed with non-retryable HTTP ${res.status}`);
        }
        retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        shouldReconnect = true;
        reconnectReason = `http-${res.status}`;
      } else {
        if (validateContentType) {
          const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
          if (!contentType.includes('text/event-stream')) {
            throw new Error(
              `SSE connection failed with unexpected Content-Type: "${contentType || '(missing)'}" (expected text/event-stream)`
            );
          }
        }

        if (res.body) {
          const queue: SSEEvent[] = [];
          let stoppedLogically = false;
          let receivedAnyEventThisAttempt = false;

          const parser = createSSEParser({
            onEvent: (evt) => {
              receivedAnyEventThisAttempt = true;
              lastEventId = evt.id;
              queue.push(evt);
            },
            onComment: (comment) => {
              options.onComment?.(comment);
            },
            onRetry: (retryMs) => {
              serverRetryMs = retryMs;
            },
            ...(lastEventId.length > 0 ? { initialLastEventId: lastEventId } : {}),
            ...(options.parserLimits ? { limits: options.parserLimits } : {}),
          });

          const reader = res.body.getReader();
          try {
            while (true) {
              const { value, done } = await readWithIdleTimeout(reader, idleTimeoutMs);
              if (done) break;
              parser.feed(value);
              while (queue.length > 0) {
                const evt = queue.shift()!;
                yield evt;
                if (options.stopOn?.(evt)) {
                  stoppedLogically = true;
                  await reader.cancel();
                  return;
                }
              }
            }
            parser.flush();
            while (queue.length > 0) {
              const evt = queue.shift()!;
              yield evt;
              if (options.stopOn?.(evt)) {
                stoppedLogically = true;
                return;
              }
            }
          } catch (readErr) {
            if (readErr instanceof IdleTimeoutError) {
              attemptController.abort(readErr);
              await reader.cancel().catch(() => {});
              throw readErr;
            }
            throw readErr;
          } finally {
            reader.releaseLock();
          }

          if (stoppedLogically) {
            return;
          }

          if (receivedAnyEventThisAttempt) {
            attempt = 0;
          }

          if (!options.stopOn && lastEventId.length === 0) {
            return;
          }

          shouldReconnect = true;
          reconnectReason = 'premature-eof';
        } else {
          return;
        }
      }
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      if (
        err instanceof Error &&
        (err.message.startsWith('SSE connection failed with non-retryable') ||
          err.message.startsWith('SSE connection failed with unexpected Content-Type'))
      ) {
        throw err;
      }
      if (err instanceof RangeError) {
        throw err;
      }
      shouldReconnect = true;
      reconnectReason =
        err instanceof IdleTimeoutError
          ? 'idle-timeout'
          : err instanceof Error
            ? err.message
            : 'network-error';
    } finally {
      options.signal?.removeEventListener('abort', forwardAbort);
    }

    if (!shouldReconnect || attempt >= maxRetries) {
      return;
    }

    attempt++;
    const computedBackoff = serverRetryMs * Math.pow(2, Math.min(attempt - 1, 4));
    const delayMs = Math.min(maxRetryMs, retryAfterMs ?? computedBackoff);
    options.onReconnect?.({ attempt, delayMs, lastEventId, reason: reconnectReason });
    await sleep(delayMs, options.signal);
  }
}
