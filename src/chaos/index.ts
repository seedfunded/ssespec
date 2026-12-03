import { createSSEParser, encodeSSEEvent } from '../parser/index.js';
import { createSSEFixture, validateSSEStream } from '../presets/index.js';
import type {
  ChaosFaultConfig,
  CreateSSEResponseOptions,
  ProbeCheck,
  ProbeOptions,
  ProbeResult,
  SSEEvent,
  SSEEventInput,
  SSEPresetName,
} from '../types.js';

/**
 * Deterministic mulberry32 PRNG for reproducible chaos chunking and jitter.
 */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Applies event-level chaos mutations (duplicate ID, malformed JSON, drop-after,
 * mixed line endings, keepalives, UTF-8 BOM) and returns raw wire bytes.
 */
export function buildChaosPayloadBytes(
  events: readonly SSEEventInput[],
  chaos: ChaosFaultConfig = {}
): Uint8Array {
  const mutated: SSEEventInput[] = [];

  for (let i = 0; i < events.length; i++) {
    if (chaos.dropAfterEvents !== undefined && i >= chaos.dropAfterEvents) {
      break;
    }

    const original = events[i]!;
    const current: SSEEventInput = { ...original };

    if (chaos.corruptJsonAtIndex === i) {
      current.data = '{"truncated": true, "broken": ';
    }

    mutated.push(current);

    if (chaos.duplicateEventIndex === i) {
      mutated.push({ ...current });
    }
  }

  let wire = '';
  for (let i = 0; i < mutated.length; i++) {
    const evt = mutated[i]!;
    if (chaos.injectKeepalives) {
      wire += ': keepalive\n\n';
    }

    if (chaos.mixedLineEndings) {
      const mode = i % 3;
      if (mode === 0) {
        wire += encodeSSEEvent(evt, '\r\n');
      } else if (mode === 1) {
        wire += encodeSSEEvent(evt, '\n').replace(/\n/g, '\r');
      } else {
        wire += encodeSSEEvent(evt, '\n');
      }
    } else {
      wire += encodeSSEEvent(evt, '\n');
    }
  }

  const encoder = new TextEncoder();
  const bodyBytes = encoder.encode(wire);

  if (!chaos.prependBom) {
    return bodyBytes;
  }

  const withBom = new Uint8Array(3 + bodyBytes.length);
  withBom[0] = 0xef;
  withBom[1] = 0xbb;
  withBom[2] = 0xbf;
  withBom.set(bodyBytes, 3);
  return withBom;
}

/**
 * Splits a Uint8Array into arbitrary chunk sizes (1-byte, fixed N-byte, or seeded random)
 * to stress-test SSE clients against mid-UTF-8 and mid-frame network fragmentation.
 */
export function sliceIntoChaosChunks(
  bytes: Uint8Array,
  chaos: ChaosFaultConfig = {}
): Uint8Array[] {
  if (bytes.length === 0) return [];

  if (chaos.splitBytes !== undefined && chaos.splitBytes > 0) {
    const step = Math.floor(chaos.splitBytes);
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += step) {
      chunks.push(bytes.subarray(offset, Math.min(offset + step, bytes.length)));
    }
    return chunks;
  }

  if (chaos.randomSplitMaxBytes !== undefined && chaos.randomSplitMaxBytes > 0) {
    const maxBytes = Math.max(1, Math.floor(chaos.randomSplitMaxBytes));
    const rand = createSeededRandom(chaos.seed ?? 42);
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const size = Math.max(1, Math.floor(rand() * maxBytes) + 1);
      chunks.push(bytes.subarray(offset, Math.min(offset + size, bytes.length)));
      offset += size;
    }
    return chunks;
  }

  return [bytes];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates a Web ReadableStream<Uint8Array> from SSE events with optional chaos
 * mutations, byte-level fragmentation, and seeded inter-chunk jitter.
 */
export function createChaosSSEStream(
  events: readonly SSEEventInput[],
  chaos: ChaosFaultConfig = {}
): ReadableStream<Uint8Array> {
  const bytes = buildChaosPayloadBytes(events, chaos);
  const chunks = sliceIntoChaosChunks(bytes, chaos);
  const rand = createSeededRandom((chaos.seed ?? 42) + 7);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]!;
          if (chaos.stallAfterChunks && i === chaos.stallAfterChunks.after) {
            await sleep(chaos.stallAfterChunks.durationMs);
          }
          if (chaos.jitterMs) {
            const [minMs, maxMs] = chaos.jitterMs;
            const span = Math.max(0, maxMs - minMs);
            const delay = Math.max(0, Math.round(minMs + rand() * span));
            if (delay > 0) {
              await sleep(delay);
            }
          }
          controller.enqueue(chunk);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

/**
 * Creates a standard Web `Response` streaming `text/event-stream` with zero open TCP ports.
 * Ideal for in-memory `fetch` mocking in Vitest, Jest, MSW, Cloudflare Workers, and Edge tests.
 */
export function createSSEResponse(
  eventsOrPreset: SSEPresetName | readonly SSEEventInput[],
  options: CreateSSEResponseOptions = {}
): Response {
  const events =
    typeof eventsOrPreset === 'string'
      ? createSSEFixture(eventsOrPreset, options.fixtureOptions)
      : eventsOrPreset;

  const stream = createChaosSSEStream(events, options.chaos);
  const headers: Record<string, string> = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    ...(options.mcpSessionId ? { 'mcp-session-id': options.mcpSessionId } : {}),
    ...options.headers,
  };

  return new Response(stream, {
    status: options.status ?? 200,
    headers,
  });
}

/**
 * Probes a live SSE endpoint, validates HTTP headers, streams & parses frames,
 * checks protocol preset compliance, and optionally verifies Last-Event-ID resumption.
 */
export async function probeSSEEndpoint(options: ProbeOptions): Promise<ProbeResult> {
  const preset = options.preset ?? 'generic';
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxEvents = options.maxEvents ?? 10000;

  const startTime = performance.now();
  let ttfbMs = 0;
  let statusCode = 0;
  let contentType = '';
  let bytesReceived = 0;
  let commentCount = 0;
  let lastEventId = '';
  const events: SSEEvent[] = [];
  const checks: ProbeCheck[] = [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const reqHeaders: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      ...options.headers,
    };

    const fetchStart = performance.now();
    const res = await fetch(options.url, {
      method,
      headers: reqHeaders,
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
    });
    ttfbMs = Math.round(performance.now() - fetchStart);

    statusCode = res.status;
    contentType = res.headers.get('content-type') ?? '';
    const mcpSessionId = res.headers.get('mcp-session-id') ?? undefined;

    checks.push({
      name: 'http-status-2xx',
      passed: statusCode >= 200 && statusCode < 300,
      detail: `HTTP ${statusCode}`,
      durationMs: ttfbMs,
    });

    const isEventStream = contentType.toLowerCase().includes('text/event-stream');
    checks.push({
      name: 'content-type-event-stream',
      passed: isEventStream,
      detail: contentType || '(missing Content-Type header)',
      durationMs: 0,
    });

    const parseStart = performance.now();
    const parser = createSSEParser({
      onEvent: (event) => {
        events.push(event);
        if (event.id) lastEventId = event.id;
      },
      onComment: () => {
        commentCount++;
      },
    });

    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          parser.feed(value);
          if (events.length >= maxEvents) {
            await reader.cancel();
            break;
          }
        }
        parser.flush();
      } finally {
        reader.releaseLock();
      }
    }

    const parseDuration = Math.round(performance.now() - parseStart);
    checks.push({
      name: 'events-received',
      passed: events.length > 0,
      detail: `${events.length} event(s), ${commentCount} comment(s), ${bytesReceived} bytes`,
      durationMs: parseDuration,
    });

    const validationStart = performance.now();
    const validation = validateSSEStream(preset, events);
    checks.push({
      name: `preset-conformance:${preset}`,
      passed: validation.valid,
      detail: validation.valid
        ? `Valid ${preset} stream (${validation.eventCount} events)`
        : validation.errors.join('; '),
      durationMs: Math.round(performance.now() - validationStart),
    });

    if (options.testResumption && events.length >= 2) {
      const firstIdEvent = events.find((e) => e.id.length > 0);
      const resumeStart = performance.now();
      if (!firstIdEvent) {
        checks.push({
          name: 'last-event-id-resumption',
          passed: false,
          detail: 'Endpoint did not emit any event IDs; cannot test Last-Event-ID resumption.',
          durationMs: 0,
        });
      } else {
        const resumeRes = await fetch(options.url, {
          method,
          headers: {
            ...reqHeaders,
            'Last-Event-ID': firstIdEvent.id,
            ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
          },
          ...(options.body !== undefined ? { body: options.body } : {}),
          signal: controller.signal,
        });

        const resumedEvents: SSEEvent[] = [];
        const resumeParser = createSSEParser({
          onEvent: (evt) => resumedEvents.push(evt),
        });
        if (resumeRes.body) {
          const rReader = resumeRes.body.getReader();
          try {
            while (true) {
              const { value, done } = await rReader.read();
              if (done) break;
              resumeParser.feed(value);
            }
            resumeParser.flush();
          } finally {
            rReader.releaseLock();
          }
        }

        const didNotReplayOldId = !resumedEvents.some((e) => e.id === firstIdEvent.id);
        const resumedCleanly = resumeRes.ok && didNotReplayOldId;
        checks.push({
          name: 'last-event-id-resumption',
          passed: resumedCleanly,
          detail: resumedCleanly
            ? `Resumed after "${firstIdEvent.id}" -> ${resumedEvents.length} remaining event(s)`
            : `Expected server to skip "${firstIdEvent.id}" (HTTP ${resumeRes.status}, received ${resumedEvents.length} events)`,
          durationMs: Math.round(performance.now() - resumeStart),
        });
      }
    }

    const passed = checks.every((c) => c.passed);
    return {
      url: options.url,
      preset,
      passed,
      statusCode,
      contentType,
      ...(mcpSessionId ? { mcpSessionId } : {}),
      eventCount: events.length,
      commentCount,
      bytesReceived,
      durationMs: Math.round(performance.now() - startTime),
      ttfbMs,
      lastEventId,
      checks,
      validation,
      events,
    };
  } finally {
    clearTimeout(timer);
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Formats a ProbeResult as JUnit XML for GitHub Actions, GitLab CI, and Jenkins.
 */
export function formatProbeJUnit(result: ProbeResult): string {
  const failures = result.checks.filter((c) => !c.passed).length;
  const totalSec = (result.durationMs / 1000).toFixed(3);
  const cases = result.checks
    .map((check) => {
      const sec = (check.durationMs / 1000).toFixed(3);
      if (check.passed) {
        return `    <testcase classname="ssespec.${escapeXml(result.preset)}" name="${escapeXml(check.name)}" time="${sec}" />`;
      }
      return [
        `    <testcase classname="ssespec.${escapeXml(result.preset)}" name="${escapeXml(check.name)}" time="${sec}">`,
        `      <failure message="${escapeXml(check.detail)}" />`,
        `    </testcase>`,
      ].join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="ssespec (${escapeXml(result.url)})" tests="${result.checks.length}" failures="${failures}" time="${totalSec}">`,
    cases,
    '</testsuite>',
    '',
  ].join('\n');
}
