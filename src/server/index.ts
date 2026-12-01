import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { buildChaosPayloadBytes, sliceIntoChaosChunks } from '../chaos/index.js';
import { createSSEFixture } from '../presets/index.js';
import type { RunningServerHandle } from '../recorder/index.js';
import type { MockServerOptions, SSEEventInput } from '../types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sliceAfterLastEventId(
  events: readonly SSEEventInput[],
  lastEventId: string | undefined
): { remaining: SSEEventInput[]; resumed: boolean } {
  if (!lastEventId) return { remaining: [...events], resumed: false };
  const idx = events.findIndex((e) => e.id === lastEventId);
  if (idx === -1) return { remaining: [...events], resumed: false };
  return { remaining: events.slice(idx + 1), resumed: true };
}

/**
 * Starts a zero-dependency local SSE mock & chaos server.
 * Supports GET/POST, CORS, Last-Event-ID resumption, Mcp-Session-Id, preset fixtures,
 * and byte-level chaos. When `chaos.dropAfterEvents` and `supportResumption` are both
 * enabled, the initial connection drops after N events and a resumed `Last-Event-ID`
 * request delivers the remaining events cleanly.
 */
export async function startMockSSEServer(
  options: MockServerOptions = {}
): Promise<RunningServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const preset = options.preset ?? 'generic';
  const delayMs = options.delayMs ?? 0;
  const supportResumption = options.supportResumption ?? true;
  const baseEvents = options.events ?? createSSEFixture(preset);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    // Drain any POST body so clients do not encounter ECONNRESET
    if (req.method === 'POST' || req.method === 'PUT') {
      for await (const _chunk of req) {
        // intentionally drained
      }
    }

    const rawLastId = req.headers['last-event-id'];
    const lastEventId = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId;
    const { remaining: eventsToSend, resumed } = supportResumption
      ? sliceAfterLastEventId(baseEvents, lastEventId)
      : { remaining: [...baseEvents], resumed: false };

    const headers: Record<string, string> = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    };

    if (options.mcpSessionId) {
      headers['mcp-session-id'] = options.mcpSessionId;
    }

    res.writeHead(200, headers);

    if (options.chaos) {
      // If client is resuming via Last-Event-ID, don't re-apply dropAfterEvents
      const effectiveChaos = resumed
        ? { ...options.chaos, dropAfterEvents: undefined }
        : options.chaos;
      const payload = buildChaosPayloadBytes(eventsToSend, effectiveChaos);
      const chunks = sliceIntoChaosChunks(payload, effectiveChaos);
      for (const chunk of chunks) {
        if (res.writableEnded || res.destroyed) break;
        if (delayMs > 0) await sleep(delayMs);
        res.write(chunk);
      }
      res.end();
      return;
    }

    for (const evt of eventsToSend) {
      if (res.writableEnded || res.destroyed) break;
      const frameBytes = buildChaosPayloadBytes([evt]);
      res.write(frameBytes);
      if (delayMs > 0) await sleep(delayMs);
    }

    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
