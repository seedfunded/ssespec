import type {
  PresetFixtureOptions,
  PresetValidationResult,
  SSEEvent,
  SSEEventInput,
  SSEPresetName,
} from '../types.js';

export const SUPPORTED_PRESETS: readonly SSEPresetName[] = [
  'generic',
  'openai',
  'anthropic',
  'gemini',
  'mcp',
] as const;

export function isSupportedPreset(name: string): name is SSEPresetName {
  return (SUPPORTED_PRESETS as readonly string[]).includes(name);
}

const DEFAULT_TOKENS = ['Hello', ' from', ' ssespec', ' —', ' streaming', ' verified!'];
const DEFAULT_UTF8_TOKENS = ['Hello', ' 🚀', ' ঢাকা', ' /', ' 東京', ' /', ' café!'];

/**
 * Generates realistic offline SSE event fixtures for OpenAI, Anthropic, Gemini,
 * MCP Streamable HTTP, or Generic EventSource streams.
 */
export function createSSEFixture(
  preset: SSEPresetName,
  options: PresetFixtureOptions = {}
): SSEEventInput[] {
  const tokens =
    options.tokens ?? (options.includeUtf8 ? DEFAULT_UTF8_TOKENS : DEFAULT_TOKENS);
  const idPrefix = options.idPrefix ?? 'evt';

  switch (preset) {
    case 'openai': {
      const model = options.model ?? 'gpt-4o-mini';
      const id = 'chatcmpl-ssespec-001';
      const created = 1764480000;
      const frames: SSEEventInput[] = [
        {
          ...(options.retryMs !== undefined ? { retry: options.retryMs } : {}),
          data: JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          }),
        },
        ...tokens.map((token) => ({
          data: JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: { content: token }, finish_reason: null }],
          }),
        })),
        {
          data: JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }),
        },
        { data: '[DONE]' },
      ];
      return frames;
    }

    case 'anthropic': {
      const model = options.model ?? 'claude-sonnet-4-20250514';
      const frames: SSEEventInput[] = [
        {
          event: 'message_start',
          ...(options.retryMs !== undefined ? { retry: options.retryMs } : {}),
          data: JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_ssespec_001',
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 18, output_tokens: 1 },
            },
          }),
        },
        {
          event: 'content_block_start',
          data: JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        },
        {
          event: 'ping',
          data: JSON.stringify({ type: 'ping' }),
        },
        ...tokens.map((token) => ({
          event: 'content_block_delta',
          data: JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: token },
          }),
        })),
        {
          event: 'content_block_stop',
          data: JSON.stringify({ type: 'content_block_stop', index: 0 }),
        },
        {
          event: 'message_delta',
          data: JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: tokens.length },
          }),
        },
        {
          event: 'message_stop',
          data: JSON.stringify({ type: 'message_stop' }),
        },
      ];
      return frames;
    }

    case 'gemini': {
      const model = options.model ?? 'gemini-2.5-flash';
      return tokens.map((token, idx) => ({
        ...(idx === 0 && options.retryMs !== undefined ? { retry: options.retryMs } : {}),
        data: JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: token }] },
              index: 0,
              ...(idx === tokens.length - 1 ? { finishReason: 'STOP' } : {}),
            },
          ],
          modelVersion: model,
          usageMetadata: {
            promptTokenCount: 14,
            candidatesTokenCount: idx + 1,
            totalTokenCount: 15 + idx,
          },
        }),
      }));
    }

    case 'mcp': {
      const frames: SSEEventInput[] = [
        // Streamable HTTP priming event (resumption anchor + retry hint)
        {
          id: `${idPrefix}-0`,
          retry: options.retryMs ?? 1000,
          data: '',
        },
        ...tokens.map((token, idx) => ({
          id: `${idPrefix}-${idx + 1}`,
          event: 'message',
          data: JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: {
              progressToken: 'tok-ssespec-1',
              progress: idx + 1,
              total: tokens.length,
              message: token,
            },
          }),
        })),
        {
          id: `${idPrefix}-${tokens.length + 1}`,
          event: 'message',
          data: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [{ type: 'text', text: tokens.join('') }],
              isError: false,
            },
          }),
        },
      ];
      return frames;
    }

    case 'generic':
    default: {
      return tokens.map((token, idx) => ({
        id: `${idPrefix}-${idx + 1}`,
        event: idx === tokens.length - 1 ? 'done' : 'chunk',
        ...(idx === 0 && options.retryMs !== undefined ? { retry: options.retryMs } : {}),
        data: token,
      }));
    }
  }
}

/**
 * Validates a parsed sequence of SSE events against the wire protocol contract
 * of the chosen preset (OpenAI, Anthropic, Gemini, MCP Streamable HTTP, or Generic).
 */
export function validateSSEStream(
  preset: SSEPresetName,
  events: readonly SSEEvent[]
): PresetValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const textParts: string[] = [];

  if (events.length === 0) {
    errors.push('Stream emitted 0 SSE events.');
    return {
      preset,
      valid: false,
      eventCount: 0,
      errors,
      warnings,
      reconstructedText: '',
    };
  }

  switch (preset) {
    case 'openai': {
      let sawDone = false;
      let sawFinishReason = false;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        if (evt.data.trim() === '[DONE]') {
          sawDone = true;
          continue;
        }
        try {
          const parsed = JSON.parse(evt.data) as {
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
          };
          if (!Array.isArray(parsed.choices)) {
            errors.push(`Event #${i}: missing "choices" array in OpenAI chunk.`);
            continue;
          }
          for (const choice of parsed.choices) {
            if (typeof choice.delta?.content === 'string') {
              textParts.push(choice.delta.content);
            }
            if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
              sawFinishReason = true;
            }
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON payload (${(err as Error).message}).`);
        }
      }

      if (!sawDone) {
        errors.push('Missing terminal OpenAI sentinel frame "data: [DONE]".');
      }
      if (!sawFinishReason) {
        warnings.push('No choice contained a non-null "finish_reason".');
      }
      break;
    }

    case 'anthropic': {
      let sawStart = false;
      let sawStop = false;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        if (evt.event === 'message_start') sawStart = true;
        if (evt.event === 'message_stop') sawStop = true;

        try {
          const parsed = JSON.parse(evt.data) as {
            type?: string;
            delta?: { type?: string; text?: string };
          };
          if (parsed.type && evt.event !== 'message' && parsed.type !== evt.event) {
            errors.push(
              `Event #${i}: SSE event "${evt.event}" does not match JSON type "${parsed.type}".`
            );
          }
          if (parsed.type === 'content_block_delta' && typeof parsed.delta?.text === 'string') {
            textParts.push(parsed.delta.text);
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON payload (${(err as Error).message}).`);
        }
      }

      if (!sawStart) errors.push('Missing "message_start" event.');
      if (!sawStop) errors.push('Missing "message_stop" terminal event.');
      break;
    }

    case 'gemini': {
      let sawFinish = false;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        try {
          const parsed = JSON.parse(evt.data) as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string }> };
              finishReason?: string;
            }>;
          };
          if (!Array.isArray(parsed.candidates)) {
            errors.push(`Event #${i}: missing "candidates" array in Gemini chunk.`);
            continue;
          }
          for (const candidate of parsed.candidates) {
            if (candidate.finishReason) sawFinish = true;
            for (const part of candidate.content?.parts ?? []) {
              if (typeof part.text === 'string') {
                textParts.push(part.text);
              }
            }
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON payload (${(err as Error).message}).`);
        }
      }

      if (!sawFinish) {
        warnings.push('No Gemini candidate included a "finishReason".');
      }
      break;
    }

    case 'mcp': {
      const seenIds = new Set<string>();
      let sawJsonRpc = false;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        if (evt.id) {
          if (seenIds.has(evt.id)) {
            warnings.push(`Event #${i}: duplicate SSE event id "${evt.id}".`);
          }
          seenIds.add(evt.id);
        }

        // MCP Streamable HTTP allows empty priming events with id/retry
        if (evt.data.trim() === '') {
          continue;
        }

        try {
          const parsed = JSON.parse(evt.data) as {
            jsonrpc?: string;
            method?: string;
            params?: { message?: string };
            result?: { content?: Array<{ type?: string; text?: string }> };
          };
          if (parsed.jsonrpc !== '2.0') {
            errors.push(`Event #${i}: expected jsonrpc "2.0", got "${String(parsed.jsonrpc)}".`);
          } else {
            sawJsonRpc = true;
          }
          if (parsed.result?.content) {
            for (const item of parsed.result.content) {
              if (item.type === 'text' && typeof item.text === 'string') {
                textParts.push(item.text);
              }
            }
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON-RPC payload (${(err as Error).message}).`);
        }
      }

      if (!sawJsonRpc) {
        errors.push('MCP SSE stream did not emit any valid JSON-RPC 2.0 messages.');
      }
      if (seenIds.size === 0) {
        warnings.push('MCP SSE stream emitted no event IDs (Last-Event-ID resumption unavailable).');
      }
      break;
    }

    case 'generic':
    default: {
      for (const evt of events) {
        textParts.push(evt.data);
      }
      break;
    }
  }

  return {
    preset,
    valid: errors.length === 0,
    eventCount: events.length,
    errors,
    warnings,
    reconstructedText: textParts.join(''),
  };
}
