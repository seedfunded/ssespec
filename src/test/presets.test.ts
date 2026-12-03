import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SUPPORTED_PRESETS,
  connectSSE,
  createSSEFixture,
  createSSEResponse,
  encodeSSEStream,
  inspectCassette,
  parseSSEStream,
  parseSSEText,
  redactUrlQuerySecrets,
  serializeCassette,
  startMockSSEServer,
  startRecordProxy,
  validateSSEStream,
} from '../index.js';

describe('ssespec — protocol presets, connectSSE, createSSEResponse, security & CommonJS parity', () => {
  it('generates and validates all 6 protocol presets with UTF-8 payloads', () => {
    for (const preset of SUPPORTED_PRESETS) {
      const fixture = createSSEFixture(preset, { includeUtf8: true });
      const wire = encodeSSEStream(fixture);
      const { events } = parseSSEText(wire);
      const validation = validateSSEStream(preset, events);

      assert.equal(validation.valid, true, `Preset "${preset}" failed: ${validation.errors.join(', ')}`);
      assert.ok(
        validation.reconstructedText.includes('🚀') && validation.reconstructedText.includes('ঢাকা'),
        `Preset "${preset}" did not reconstruct UTF-8 text: ${validation.reconstructedText}`
      );
    }
  });

  it('detects missing [DONE] sentinel in OpenAI streams', () => {
    const fixture = createSSEFixture('openai').slice(0, -1); // strip [DONE]
    const { events } = parseSSEText(encodeSSEStream(fixture));
    const res = validateSSEStream('openai', events);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('[DONE]')));
  });

  it('detects missing message_stop in Anthropic streams', () => {
    const fixture = createSSEFixture('anthropic').slice(0, -1);
    const { events } = parseSSEText(encodeSSEStream(fixture));
    const res = validateSSEStream('anthropic', events);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('message_stop')));
  });

  it('detects invalid JSON-RPC version in MCP Streamable HTTP streams', () => {
    const { events } = parseSSEText('id: 1\ndata: {"jsonrpc":"1.0","method":"ping"}\n\n');
    const res = validateSSEStream('mcp', events);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('jsonrpc "2.0"')));
  });

  it('CommonJS require() build exports and parses identically to ESM', () => {
    const require = createRequire(import.meta.url);
    const cjs = require('../../cjs/index.cjs') as typeof import('../index.js');
    const fixture = cjs.createSSEFixture('mcp', { includeUtf8: true });
    const wire = cjs.encodeSSEStream(fixture);
    const { events } = cjs.parseSSEText(wire);
    const validation = cjs.validateSSEStream('mcp', events);
    assert.equal(validation.valid, true);
    assert.ok(validation.reconstructedText.includes('東京'));
  });

  it('validates openai-responses preset, enforces event/type parity, and detects out-of-order sequence_number', () => {
    const fixture = createSSEFixture('openai-responses', { includeUtf8: true });
    const wire = encodeSSEStream(fixture);
    const { events } = parseSSEText(wire);
    const ok = validateSSEStream('openai-responses', events);
    assert.equal(ok.valid, true, ok.errors.join('; '));
    assert.ok(ok.reconstructedText.includes('東京'));

    const swapped = [...events];
    const tmp = swapped[2]!;
    swapped[2] = swapped[3]!;
    swapped[3] = tmp;
    const bad = validateSSEStream('openai-responses', swapped);
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes('out-of-order sequence_number')));

    const mismatched = [...events];
    mismatched[2] = { ...mismatched[2]!, event: 'wrong.event.name' };
    const badEvent = validateSSEStream('openai-responses', mismatched);
    assert.equal(badEvent.valid, false);
    assert.ok(badEvent.errors.some((e) => e.includes('does not match JSON type')));
  });

  it('supports Anthropic thinking, tool-use, and terminal error modes', () => {
    for (const mode of ['thinking', 'tool-use', 'error'] as const) {
      const fixture = createSSEFixture('anthropic', { anthropicMode: mode, includeUtf8: true });
      const wire = encodeSSEStream(fixture);
      const { events } = parseSSEText(wire);
      const res = validateSSEStream('anthropic', events);
      assert.equal(res.valid, true, `Anthropic mode "${mode}" failed: ${res.errors.join('; ')}`);
      if (mode === 'thinking') {
        assert.ok(res.reconstructedThinking?.includes('Verifying SSE frame boundaries'));
      }
    }
  });

  it('connectSSE reconnects with Last-Event-ID, captures Mcp-Session-Id, calls onOpen, and records mock server requests', async () => {
    const server = await startMockSSEServer({
      preset: 'mcp',
      mcpSessionId: 'mcp-sess-99',
      supportResumption: true,
      chaos: { dropAfterEvents: 3, splitBytes: 3 },
      events: createSSEFixture('mcp', { retryMs: 10, includeUtf8: true }),
    });

    const reconnects: Array<{ attempt: number; lastEventId: string }> = [];
    let capturedSessionId: string | undefined;
    let openCount = 0;

    try {
      const received = [];
      for await (const evt of connectSSE(server.url, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
        maxRetries: 3,
        onOpen: (res) => {
          openCount++;
          assert.equal(res.status, 200);
        },
        onSessionId: (id) => {
          capturedSessionId = id;
        },
        onReconnect: (info) => {
          reconnects.push({ attempt: info.attempt, lastEventId: info.lastEventId });
        },
        stopOn: (evt) => {
          if (!evt.data) return false;
          try {
            const parsed = JSON.parse(evt.data) as { id?: number };
            return parsed.id === 1;
          } catch {
            return false;
          }
        },
      })) {
        received.push(evt);
      }

      assert.equal(openCount, 2);
      assert.equal(capturedSessionId, 'mcp-sess-99');
      assert.equal(reconnects.length, 1);
      assert.equal(reconnects[0]?.lastEventId, 'evt-2');

      // Verify MockServerHandle.requests captured both initial + resumed requests cleanly
      assert.equal(server.requests.length, 2);
      assert.equal(server.requests[0]?.method, 'POST');
      assert.equal(server.requests[1]?.headers['last-event-id'], 'evt-2');
      assert.equal(server.requests[1]?.headers['mcp-session-id'], 'mcp-sess-99');

      const validation = validateSSEStream('mcp', received);
      assert.equal(validation.valid, true, validation.errors.join('; '));
      assert.ok(validation.reconstructedText.includes('🚀'));
    } finally {
      await server.close();
    }
  });

  it('connectSSE fails fast on non-SSE Content-Type and rejects CRLF in lastEventId', async () => {
    const htmlFetch = async () =>
      new Response('<html>Login</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });

    await assert.rejects(async () => {
      for await (const _evt of connectSSE('https://example.test/sse', { fetch: htmlFetch })) {
        // unreachable
      }
    }, /unexpected Content-Type/);

    await assert.rejects(async () => {
      for await (const _evt of connectSSE('https://example.test/sse', {
        lastEventId: '1\r\nX-Injected: yes',
        fetch: htmlFetch,
      })) {
        // unreachable
      }
    }, /cannot contain CR, LF, or NULL/);
  });

  it('createSSEResponse builds an in-memory Web Response for zero-port fetch mocking', async () => {
    const res = createSSEResponse('openai-responses', {
      mcpSessionId: 'edge-sess-1',
      fixtureOptions: { includeUtf8: true },
      chaos: { splitBytes: 2, prependBom: true },
    });

    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));
    assert.equal(res.headers.get('mcp-session-id'), 'edge-sess-1');

    const events = [];
    for await (const evt of parseSSEStream(res.body!)) {
      events.push(evt);
    }
    const report = validateSSEStream('openai-responses', events);
    assert.equal(report.valid, true);
    assert.ok(report.reconstructedText.includes('🚀'));
  });

  it('redactUrlQuerySecrets redacts API keys and tokens in query strings and recorder blocks SSRF paths', async () => {
    const safePath = redactUrlQuerySecrets(
      '/v1beta/models/gemini:streamGenerateContent?alt=sse&key=AIzaSecret123&token=tok999'
    );
    assert.equal(safePath.includes('AIzaSecret123'), false);
    assert.equal(safePath.includes('tok999'), false);
    assert.ok(safePath.includes('alt=sse'));

    const upstream = await startMockSSEServer({ preset: 'generic' });
    const proxy = await startRecordProxy({
      upstream: upstream.url,
      outputFile: join(tmpdir(), 'ssespec-ssrf-test-unused.sse.jsonl'),
    });

    try {
      const res = await fetch(`${proxy.url}//evil.example.com/steal`);
      assert.equal(res.status, 400);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('inspects a recorded .sse.jsonl cassette cleanly', () => {
    const jsonl = serializeCassette([
      {
        type: 'meta',
        version: 1,
        recordedAt: '2026-12-01T12:00:00.000Z',
        method: 'POST',
        path: '/v1/responses',
        statusCode: 200,
        requestHeaders: { authorization: '[REDACTED]' },
        responseHeaders: { 'content-type': 'text/event-stream' },
      },
      {
        type: 'chunk',
        offsetMs: 12,
        dataBase64: Buffer.from('id: r1\nevent: ping\ndata: ok\n\n').toString('base64'),
      },
    ]);

    const summary = inspectCassette(jsonl);
    assert.equal(summary.method, 'POST');
    assert.equal(summary.path, '/v1/responses');
    assert.equal(summary.eventCount, 1);
    assert.equal(summary.durationMs, 12);
    assert.equal(summary.lastEventId, 'r1');
  });

  it('connectSSE detects stalled zombie streams via idleTimeoutMs and recovers with Last-Event-ID', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      if (calls === 1) {
        // First connection emits 1 event then stalls for 500ms (triggers idleTimeoutMs=40)
        return createSSEResponse(
          [
            { id: 's-1', retry: 5, data: '{"step":1}' },
            { id: 's-2', data: '{"step":2}' },
          ],
          {
            chaos: { splitBytes: 36, stallAfterChunks: { after: 1, durationMs: 500 } },
          }
        );
      }
      assert.equal(headers.get('last-event-id'), 's-1');
      return createSSEResponse([{ id: 's-2', data: '{"step":2}' }]);
    };

    const reasons: string[] = [];
    const seen: string[] = [];
    for await (const evt of connectSSE('https://example.test/stream', {
      fetch: mockFetch,
      idleTimeoutMs: 40,
      maxRetries: 2,
      onReconnect: (info) => reasons.push(info.reason),
      stopOn: (e) => e.id === 's-2',
    })) {
      seen.push(evt.id);
    }

    assert.equal(calls, 2);
    assert.deepEqual(reasons, ['idle-timeout']);
    assert.deepEqual(seen, ['s-1', 's-2']);
  });
});
