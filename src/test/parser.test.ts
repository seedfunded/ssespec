import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSSEParser,
  createSSETransformStream,
  encodeSSEEvent,
  encodeSSEStream,
  parseSSEStream,
  parseSSEText,
} from '../index.js';
import { createChaosSSEStream } from '../chaos/index.js';
import type { SSEEvent } from '../types.js';

describe('ssespec — WHATWG SSE parser & encoder', () => {
  it('parses standard events, multi-line data, comments, retry, and persistent id', () => {
    const raw = [
      ': keepalive comment',
      'id: evt-1',
      'event: token',
      'retry: 2500',
      'data: line one',
      'data: line two',
      '',
      'data: inherits id and defaults event to message',
      '',
      '',
    ].join('\n');

    const { events, comments } = parseSSEText(raw);
    assert.deepEqual(comments, ['keepalive comment']);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {
      event: 'token',
      data: 'line one\nline two',
      id: 'evt-1',
      retry: 2500,
    });
    assert.deepEqual(events[1], {
      event: 'message',
      data: 'inherits id and defaults event to message',
      id: 'evt-1',
    });
  });

  it('strips leading UTF-8 BOM and handles mixed \\r\\n, \\r, and \\n line endings', () => {
    const raw = '\uFEFFid: 1\r\ndata: crlf\r\n\r\nid: 2\rdata: cr\r\rid: 3\ndata: lf\n\n';
    const { events } = parseSSEText(raw);
    assert.equal(events.length, 3);
    assert.equal(events[0]?.data, 'crlf');
    assert.equal(events[1]?.data, 'cr');
    assert.equal(events[2]?.data, 'lf');
  });

  it('ignores id containing U+0000 NULL and invalid non-digit retry values per WHATWG spec', () => {
    const raw = [
      'id: good-id',
      'retry: 1000',
      'data: first',
      '',
      'id: bad\0id',
      'retry: 500ms',
      'data: second',
      '',
      '',
    ].join('\n');

    const { events } = parseSSEText(raw);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.id, 'good-id');
    assert.equal(events[0]?.retry, 1000);
    assert.equal(events[1]?.id, 'good-id');
    assert.equal(events[1]?.retry, undefined);
  });

  it('losslessly decodes 1-byte fragmented streams with multi-byte UTF-8 and emoji', async () => {
    const inputEvents = [
      { id: 'u1', event: 'delta', data: 'Streaming 🚀 ঢাকা / 東京 / café' },
      { id: 'u2', event: 'delta', data: 'Line A\nLine B ✨' },
    ];

    const stream = createChaosSSEStream(inputEvents, {
      splitBytes: 1,
      prependBom: true,
      mixedLineEndings: true,
      injectKeepalives: true,
    });

    const parsed: SSEEvent[] = [];
    for await (const evt of parseSSEStream(stream)) {
      parsed.push(evt);
    }

    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.data, 'Streaming 🚀 ঢাকা / 東京 / café');
    assert.equal(parsed[0]?.id, 'u1');
    assert.equal(parsed[1]?.data, 'Line A\nLine B ✨');
    assert.equal(parsed[1]?.id, 'u2');
  });

  it('works with Web TransformStream (Edge / Workers / Node 20+)', async () => {
    const wire = encodeSSEStream([
      { id: 't1', data: 'alpha' },
      { id: 't2', event: 'done', data: 'beta' },
    ]);
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = encoder.encode(wire);
        controller.enqueue(bytes.subarray(0, 7));
        controller.enqueue(bytes.subarray(7));
        controller.close();
      },
    });

    const reader = source.pipeThrough(createSSETransformStream()).getReader();
    const out: SSEEvent[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(value);
    }

    assert.equal(out.length, 2);
    assert.equal(out[0]?.data, 'alpha');
    assert.equal(out[1]?.event, 'done');
    assert.equal(out[1]?.data, 'beta');
  });

  it('rejects CR/LF injection in event or id fields when encoding', () => {
    assert.throws(() => encodeSSEEvent({ event: 'bad\nevent', data: 'x' }), /CR or LF/);
    assert.throws(() => encodeSSEEvent({ id: 'bad\rid', data: 'x' }), /CR or LF/);
    assert.throws(() => encodeSSEEvent({ id: 'bad\0id', data: 'x' }), /NULL/);
    assert.throws(() => encodeSSEEvent({ retry: -10, data: 'x' }), /non-negative integer/);
  });

  it('handles CR split across chunk boundary (\\r in chunk 1, \\n in chunk 2)', () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser({ onEvent: (e) => events.push(e) });
    parser.feed('data: hello\r');
    parser.feed('\n\r');
    parser.feed('\ndata: world\r\n\r\n');
    parser.flush();

    assert.equal(events.length, 2);
    assert.equal(events[0]?.data, 'hello');
    assert.equal(events[1]?.data, 'world');
  });

  it('enforces maxLineLength, maxDataFields, and maxEventSize bounds against memory DoS', () => {
    assert.throws(
      () => parseSSEText('data: ' + 'x'.repeat(200) + '\n\n', { maxLineLength: 64 }),
      RangeError
    );

    const manyFields = 'data: a\n'.repeat(15) + '\n';
    assert.throws(
      () => parseSSEText(manyFields, { maxDataFields: 10 }),
      RangeError
    );

    assert.throws(
      () => parseSSEText('data: 1234567890\ndata: 1234567890\n\n', { maxEventSize: 12 }),
      RangeError
    );
  });

  it('validates initialLastEventId against CR/LF/NULL injection', () => {
    assert.throws(
      () => createSSEParser({ onEvent: () => {}, initialLastEventId: 'ok\ndata: injected' }),
      /CR or LF/
    );
    assert.throws(
      () => createSSEParser({ onEvent: () => {}, initialLastEventId: 'bad\0id' }),
      /NULL/
    );
  });

  it('WHATWG 9.2.6: unterminated id: at EOF does not overwrite committed lastEventId', () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser({ onEvent: (e) => events.push(e) });
    parser.feed('id: committed-1\ndata: ok\n\nid: uncommitted-2\ndata: partial');
    parser.flush();

    assert.equal(events.length, 1);
    assert.equal(parser.lastEventId, 'committed-1');
  });

  it('parseSSEJson yields typed JSON events while skipping empty priming frames and [DONE]', async () => {
    const { parseSSEJson } = await import('../index.js');
    const raw = [
      'id: 0\ndata: \n\n',
      'id: 1\nevent: delta\ndata: {"token":"hi"}\n\n',
      'id: 2\ndata: [DONE]\n\n',
    ].join('');
    const stream = new ReadableStream<string>({
      start(c) {
        c.enqueue(raw);
        c.close();
      },
    });

    const items: Array<{ id: string; token: string }> = [];
    for await (const evt of parseSSEJson<{ token: string }>(stream)) {
      items.push({ id: evt.id, token: evt.data.token });
    }
    assert.deepEqual(items, [{ id: '1', token: 'hi' }]);
  });
});
