import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { sliceIntoChaosChunks } from '../chaos/index.js';
import { createSSEParser } from '../parser/index.js';
import type {
  CassetteChunkRecord,
  CassetteHeaderRecord,
  CassetteInspection,
  CassetteRecord,
  RecorderOptions,
  ReplayerOptions,
  SSEEvent,
} from '../types.js';

const DEFAULT_MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const DEFAULT_SENSITIVE_HEADER_PATTERNS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'apikey',
  'token',
  'secret',
  'password',
  'x-goog-api-key',
  'x-api-key',
  'anthropic-api-key',
  'openai-organization',
];

const SENSITIVE_QUERY_PARAM_PATTERNS = [
  'key',
  'api_key',
  'apikey',
  'token',
  'access_token',
  'secret',
  'auth',
  'password',
  'signature',
];

export function isSensitiveHeader(name: string, extraRedact: readonly string[] = []): boolean {
  const lower = name.toLowerCase();
  if (extraRedact.some((h) => h.toLowerCase() === lower)) {
    return true;
  }
  return DEFAULT_SENSITIVE_HEADER_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Copies HTTP headers while automatically redacting credentials, API keys, cookies, and tokens.
 */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
  extraRedact: readonly string[] = []
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const lower = key.toLowerCase();
    if (DANGEROUS_KEYS.has(lower)) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    out[lower] = isSensitiveHeader(key, extraRedact) ? '[REDACTED]' : value;
  }
  return out;
}

/**
 * Redacts sensitive query string parameters (e.g. Gemini `?key=AIza...`, `?api_key=...`, `?token=...`)
 * before persisting recorded paths to `.sse.jsonl` cassettes.
 */
export function redactUrlQuerySecrets(pathnameWithSearch: string): string {
  const qIndex = pathnameWithSearch.indexOf('?');
  if (qIndex === -1) return pathnameWithSearch;
  const pathname = pathnameWithSearch.slice(0, qIndex);
  const params = new URLSearchParams(pathnameWithSearch.slice(qIndex + 1));
  let modified = false;

  for (const [key] of params.entries()) {
    const lower = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAM_PATTERNS.some((p) => lower === p || lower.includes(p))) {
      params.set(key, '[REDACTED]');
      modified = true;
    }
  }

  return modified ? `${pathname}?${params.toString()}` : pathnameWithSearch;
}

export function serializeCassette(records: readonly CassetteRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

export function parseCassette(jsonl: string): {
  meta: CassetteHeaderRecord;
  chunks: CassetteChunkRecord[];
} {
  const lines = jsonl
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let meta: CassetteHeaderRecord | undefined;
  const chunks: CassetteChunkRecord[] = [];

  for (const line of lines) {
    const record = JSON.parse(line) as CassetteRecord;
    if (record.type === 'meta') {
      meta = record;
    } else if (record.type === 'chunk') {
      chunks.push(record);
    }
  }

  if (!meta) {
    throw new Error('Invalid ssespec cassette: missing "meta" header record.');
  }

  return { meta, chunks };
}

/**
 * Parses and summarizes a `.sse.jsonl` cassette file (metadata, chunk timing,
 * total bytes, parsed SSE events, and last event ID).
 */
export function inspectCassette(jsonl: string): CassetteInspection {
  const { meta, chunks } = parseCassette(jsonl);
  const events: SSEEvent[] = [];
  let commentCount = 0;
  let totalBytes = 0;
  let durationMs = 0;

  const parser = createSSEParser({
    onEvent: (evt) => events.push(evt),
    onComment: () => {
      commentCount++;
    },
  });

  for (const chunk of chunks) {
    const bytes = new Uint8Array(Buffer.from(chunk.dataBase64, 'base64'));
    totalBytes += bytes.byteLength;
    if (chunk.offsetMs > durationMs) {
      durationMs = chunk.offsetMs;
    }
    parser.feed(bytes);
  }
  parser.flush();

  return {
    method: meta.method,
    path: meta.path,
    statusCode: meta.statusCode,
    recordedAt: meta.recordedAt,
    requestHeaders: meta.requestHeaders,
    responseHeaders: meta.responseHeaders,
    chunkCount: chunks.length,
    totalBytes,
    durationMs,
    eventCount: events.length,
    commentCount,
    lastEventId: parser.lastEventId,
    events,
  };
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new RangeError(`Request body exceeded maximum size of ${maxBytes} bytes.`);
    }
    parts.push(buf);
  }
  return Buffer.concat(parts);
}

export interface RunningServerHandle {
  server: Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Starts a transparent local SSE recording proxy that forwards requests to `upstream`,
 * streams bytes back to the client in real time, and saves a header- and query-redacted
 * `.sse.jsonl` cassette preserving exact chunk timing and UTF-8 byte boundaries.
 *
 * Security: enforces strict upstream origin matching (rejects absolute/protocol-relative
 * URLs to prevent open-proxy SSRF) and bounds incoming request body size.
 */
export async function startRecordProxy(options: RecorderOptions): Promise<RunningServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const maxBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const upstreamUrl = new URL(options.upstream);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const rawReqUrl = req.url ?? '/';
      // Prevent open-proxy / SSRF bypass via absolute URLs or protocol-relative paths (`//evil.com`)
      if (!rawReqUrl.startsWith('/') || rawReqUrl.startsWith('//')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid relative request path.' }));
        return;
      }

      const targetUrl = new URL(rawReqUrl, upstreamUrl);
      if (targetUrl.origin !== upstreamUrl.origin) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin proxy requests are not allowed.' }));
        return;
      }

      const bodyBuffer =
        req.method && req.method !== 'GET' && req.method !== 'HEAD'
          ? await readRequestBody(req, maxBodyBytes)
          : undefined;

      const forwardHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
        forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
      }

      const upstreamRes = await fetch(targetUrl, {
        method: req.method ?? 'GET',
        headers: forwardHeaders,
        ...(bodyBuffer && bodyBuffer.length > 0 ? { body: new Uint8Array(bodyBuffer) } : {}),
      });

      const responseHeadersObj: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'transfer-encoding' || key.toLowerCase() === 'content-length') {
          return;
        }
        responseHeadersObj[key] = value;
      });

      res.writeHead(upstreamRes.status, responseHeadersObj);

      const records: CassetteRecord[] = [
        {
          type: 'meta',
          version: 1,
          recordedAt: new Date().toISOString(),
          method: req.method ?? 'GET',
          path: redactUrlQuerySecrets(targetUrl.pathname + targetUrl.search),
          statusCode: upstreamRes.status,
          requestHeaders: redactHeaders(req.headers, options.redactHeaders),
          responseHeaders: redactHeaders(responseHeadersObj, options.redactHeaders),
        },
      ];

      const startTime = performance.now();
      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const offsetMs = Math.round(performance.now() - startTime);
            records.push({
              type: 'chunk',
              offsetMs,
              dataBase64: Buffer.from(value).toString('base64'),
            });
            res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }

      res.end();
      await writeFile(options.outputFile, serializeCassette(records), 'utf8');
    } catch (err) {
      const status = err instanceof RangeError ? 413 : 502;
      if (!res.headersSent) {
        res.writeHead(status, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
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
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Replays a recorded `.sse.jsonl` cassette deterministically at `speed` (0 = instant,
 * 1 = original realtime timing, 10 = 10x faster), with optional chaos chunk fragmentation.
 */
export async function startReplayServer(options: ReplayerOptions): Promise<RunningServerHandle> {
  const raw = await readFile(options.inputFile, 'utf8');
  const { meta, chunks } = parseCassette(raw);
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const speed = options.speed ?? 0;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      // Drain POST/PUT request bodies so clients do not encounter ECONNRESET
      if (req.method === 'POST' || req.method === 'PUT') {
        for await (const _chunk of req) {
          // intentionally drained
        }
      }

      const headers: Record<string, string> = {
        'content-type': meta.responseHeaders['content-type'] ?? 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      };

      res.writeHead(meta.statusCode || 200, headers);

      let prevOffset = 0;
      for (const chunk of chunks) {
        if (res.writableEnded || res.destroyed) break;
        const deltaMs = Math.max(0, chunk.offsetMs - prevOffset);
        prevOffset = chunk.offsetMs;

        if (speed > 0 && deltaMs > 0) {
          await sleep(Math.round(deltaMs / speed));
        }

        const rawBytes = new Uint8Array(Buffer.from(chunk.dataBase64, 'base64'));
        const subChunks = options.chaos ? sliceIntoChaosChunks(rawBytes, options.chaos) : [rawBytes];
        for (const sub of subChunks) {
          if (res.writableEnded || res.destroyed) break;
          res.write(sub);
        }
      }

      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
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
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
