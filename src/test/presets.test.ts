import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  SUPPORTED_PRESETS,
  createSSEFixture,
  encodeSSEStream,
  parseSSEText,
  validateSSEStream,
} from '../index.js';

describe('ssespec — protocol presets & CommonJS parity', () => {
  it('generates and validates all 5 protocol presets with UTF-8 payloads', () => {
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
});
