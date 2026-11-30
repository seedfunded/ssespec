import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatProbeJUnit,
  parseCassette,
  probeSSEEndpoint,
  redactHeaders,
  startMockSSEServer,
  startRecordProxy,
  startReplayServer,
} from '../index.js';

describe('ssespec — mock server, chaos probe & record/replay proxy', () => {
  it('probes an MCP mock server under random-byte chaos and verifies Last-Event-ID resumption', async () => {
    const server = await startMockSSEServer({
      preset: 'mcp',
      chaos: {
        randomSplitMaxBytes: 5,
        seed: 1337,
        prependBom: true,
        mixedLineEndings: true,
        injectKeepalives: true,
      },
      supportResumption: true,
    });

    try {
      const result = await probeSSEEndpoint({
        url: server.url,
        preset: 'mcp',
        testResumption: true,
      });

      assert.equal(result.passed, true, JSON.stringify(result.checks, null, 2));
      assert.equal(result.statusCode, 200);
      assert.ok(result.commentCount > 0);
      assert.ok(result.checks.some((c) => c.name === 'last-event-id-resumption' && c.passed));

      const junit = formatProbeJUnit(result);
      assert.ok(junit.includes('<testsuite'));
      assert.ok(junit.includes('failures="0"'));
    } finally {
      await server.close();
    }
  });

  it('catches corrupted JSON chaos frames during OpenAI endpoint probing', async () => {
    const server = await startMockSSEServer({
      preset: 'openai',
      chaos: {
        corruptJsonAtIndex: 2,
      },
    });

    try {
      const result = await probeSSEEndpoint({
        url: server.url,
        preset: 'openai',
      });
      assert.equal(result.passed, false);
      assert.equal(result.validation.valid, false);
      assert.ok(result.validation.errors.some((e) => e.includes('invalid JSON')));
    } finally {
      await server.close();
    }
  });

  it('records a live SSE stream with sensitive headers redacted and replays it deterministically', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'ssespec-test-'));
    const cassettePath = join(tempDir, 'anthropic.sse.jsonl');

    const upstream = await startMockSSEServer({
      preset: 'anthropic',
      delayMs: 2,
    });
    const recorder = await startRecordProxy({
      upstream: upstream.url,
      outputFile: cassettePath,
      redactHeaders: ['x-custom-secret'],
    });

    try {
      // Hit the recorder proxy with sensitive credentials
      const liveProbe = await probeSSEEndpoint({
        url: `${recorder.url}/v1/messages`,
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-ant-live-secret-12345',
          'x-api-key': 'super-secret-key',
          'x-custom-secret': 'top-secret-value',
          'x-trace-id': 'trace-keep-me',
        },
        body: JSON.stringify({ model: 'claude-sonnet-4-20250514', stream: true }),
        preset: 'anthropic',
      });
      assert.equal(liveProbe.passed, true);

      // Verify cassette saved cleanly with ALL secrets redacted
      const rawCassette = await readFile(cassettePath, 'utf8');
      assert.equal(rawCassette.includes('sk-ant-live-secret-12345'), false);
      assert.equal(rawCassette.includes('super-secret-key'), false);
      assert.equal(rawCassette.includes('top-secret-value'), false);

      const { meta, chunks } = parseCassette(rawCassette);
      assert.equal(meta.requestHeaders['authorization'], '[REDACTED]');
      assert.equal(meta.requestHeaders['x-api-key'], '[REDACTED]');
      assert.equal(meta.requestHeaders['x-custom-secret'], '[REDACTED]');
      assert.equal(meta.requestHeaders['x-trace-id'], 'trace-keep-me');
      assert.ok(chunks.length > 0);

      // Replay the cassette offline with 1-byte chaos fragmentation
      const replayer = await startReplayServer({
        inputFile: cassettePath,
        speed: 0,
        chaos: { splitBytes: 1 },
      });

      try {
        const replayProbe = await probeSSEEndpoint({
          url: replayer.url,
          preset: 'anthropic',
        });
        assert.equal(replayProbe.passed, true);
        assert.equal(
          replayProbe.validation.reconstructedText,
          liveProbe.validation.reconstructedText
        );
      } finally {
        await replayer.close();
      }
    } finally {
      await recorder.close();
      await upstream.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts sensitive headers case-insensitively', () => {
    const redacted = redactHeaders({
      Authorization: 'Bearer abc',
      'X-Goog-Api-Key': 'AIza123',
      Cookie: 'sid=xyz',
      'Content-Type': 'application/json',
    });
    assert.equal(redacted['authorization'], '[REDACTED]');
    assert.equal(redacted['x-goog-api-key'], '[REDACTED]');
    assert.equal(redacted['cookie'], '[REDACTED]');
    assert.equal(redacted['content-type'], 'application/json');
  });
});
