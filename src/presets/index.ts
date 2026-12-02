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
  'openai-responses',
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
 * Generates realistic offline SSE event fixtures for OpenAI Chat Completions,
 * OpenAI Responses API, Anthropic Messages (text, thinking, tool-use, error),
 * Gemini, MCP Streamable HTTP, or Generic EventSource streams.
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

    case 'openai-responses': {
      const model = options.model ?? 'gpt-4.1-mini';
      const responseId = 'resp_ssespec_001';
      const itemId = 'msg_ssespec_001';
      const fullText = tokens.join('');
      let seq = 0;

      const frames: SSEEventInput[] = [
        {
          event: 'response.created',
          ...(options.retryMs !== undefined ? { retry: options.retryMs } : {}),
          data: JSON.stringify({
            type: 'response.created',
            sequence_number: seq++,
            response: {
              id: responseId,
              object: 'response',
              status: 'in_progress',
              model,
              output: [],
            },
          }),
        },
        {
          event: 'response.output_item.added',
          data: JSON.stringify({
            type: 'response.output_item.added',
            sequence_number: seq++,
            output_index: 0,
            item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          }),
        },
        {
          event: 'response.content_part.added',
          data: JSON.stringify({
            type: 'response.content_part.added',
            sequence_number: seq++,
            item_id: itemId,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '' },
          }),
        },
        ...tokens.map((token) => ({
          event: 'response.output_text.delta',
          data: JSON.stringify({
            type: 'response.output_text.delta',
            sequence_number: seq++,
            item_id: itemId,
            output_index: 0,
            content_index: 0,
            delta: token,
          }),
        })),
        {
          event: 'response.output_text.done',
          data: JSON.stringify({
            type: 'response.output_text.done',
            sequence_number: seq++,
            item_id: itemId,
            output_index: 0,
            content_index: 0,
            text: fullText,
          }),
        },
        {
          event: 'response.completed',
          data: JSON.stringify({
            type: 'response.completed',
            sequence_number: seq++,
            response: {
              id: responseId,
              object: 'response',
              status: 'completed',
              model,
              usage: { input_tokens: 18, output_tokens: tokens.length, total_tokens: 18 + tokens.length },
            },
          }),
        },
      ];
      return frames;
    }

    case 'anthropic': {
      const model = options.model ?? 'claude-sonnet-4-20250514';
      const mode = options.anthropicMode ?? 'text';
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
      ];

      if (mode === 'error') {
        frames.push({
          event: 'error',
          data: JSON.stringify({
            type: 'error',
            error: {
              type: 'overloaded_error',
              message: 'Overloaded',
            },
          }),
        });
        return frames;
      }

      if (mode === 'thinking') {
        frames.push(
          {
            event: 'content_block_start',
            data: JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'thinking', thinking: '' },
            }),
          },
          {
            event: 'content_block_delta',
            data: JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'Verifying SSE frame boundaries...' },
            }),
          },
          {
            event: 'content_block_delta',
            data: JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'signature_delta', signature: 'sig_ssespec_verified' },
            }),
          },
          {
            event: 'content_block_stop',
            data: JSON.stringify({ type: 'content_block_stop', index: 0 }),
          }
        );
      }

      const textIndex = mode === 'thinking' ? 1 : 0;
      frames.push(
        {
          event: 'content_block_start',
          data: JSON.stringify({
            type: 'content_block_start',
            index: textIndex,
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
            index: textIndex,
            delta: { type: 'text_delta', text: token },
          }),
        })),
        {
          event: 'content_block_stop',
          data: JSON.stringify({ type: 'content_block_stop', index: textIndex }),
        }
      );

      if (mode === 'tool-use') {
        const toolIndex = textIndex + 1;
        frames.push(
          {
            event: 'content_block_start',
            data: JSON.stringify({
              type: 'content_block_start',
              index: toolIndex,
              content_block: { type: 'tool_use', id: 'toolu_ssespec_01', name: 'probe_sse', input: {} },
            }),
          },
          {
            event: 'content_block_delta',
            data: JSON.stringify({
              type: 'content_block_delta',
              index: toolIndex,
              delta: { type: 'input_json_delta', partial_json: '{"preset":' },
            }),
          },
          {
            event: 'content_block_delta',
            data: JSON.stringify({
              type: 'content_block_delta',
              index: toolIndex,
              delta: { type: 'input_json_delta', partial_json: '"mcp"}' },
            }),
          },
          {
            event: 'content_block_stop',
            data: JSON.stringify({ type: 'content_block_stop', index: toolIndex }),
          }
        );
      }

      frames.push(
        {
          event: 'message_delta',
          data: JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: mode === 'tool-use' ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: tokens.length },
          }),
        },
        {
          event: 'message_stop',
          data: JSON.stringify({ type: 'message_stop' }),
        }
      );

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
 * of the chosen preset (OpenAI, OpenAI Responses, Anthropic, Gemini, MCP, or Generic).
 */
export function validateSSEStream(
  preset: SSEPresetName,
  events: readonly SSEEvent[]
): PresetValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];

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

    case 'openai-responses': {
      let sawCreated = false;
      let sawTerminal = false;
      let lastSeq = -1;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        try {
          const parsed = JSON.parse(evt.data) as {
            type?: string;
            sequence_number?: number;
            delta?: string;
          };
          if (parsed.type && evt.event !== 'message' && parsed.type !== evt.event) {
            errors.push(
              `Event #${i}: SSE event "${evt.event}" does not match JSON type "${parsed.type}".`
            );
          }
          if (parsed.type === 'response.created') sawCreated = true;
          if (
            parsed.type === 'response.completed' ||
            parsed.type === 'response.failed' ||
            parsed.type === 'response.incomplete' ||
            parsed.type === 'error'
          ) {
            sawTerminal = true;
          }
          if (typeof parsed.sequence_number === 'number') {
            if (parsed.sequence_number <= lastSeq) {
              errors.push(
                `Event #${i}: out-of-order sequence_number ${parsed.sequence_number} (previous ${lastSeq}).`
              );
            }
            lastSeq = parsed.sequence_number;
          }
          if (parsed.type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
            textParts.push(parsed.delta);
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON payload (${(err as Error).message}).`);
        }
      }

      if (!sawCreated) errors.push('Missing "response.created" event.');
      if (!sawTerminal) errors.push('Missing terminal event ("response.completed", "response.failed", or "error").');
      break;
    }

    case 'anthropic': {
      let sawStart = false;
      let sawStop = false;
      let sawError = false;

      for (let i = 0; i < events.length; i++) {
        const evt = events[i]!;
        if (evt.event === 'message_start') sawStart = true;
        if (evt.event === 'message_stop') sawStop = true;
        if (evt.event === 'error') sawError = true;

        try {
          const parsed = JSON.parse(evt.data) as {
            type?: string;
            delta?: { type?: string; text?: string; thinking?: string; partial_json?: string };
          };
          if (parsed.type && evt.event !== 'message' && parsed.type !== evt.event) {
            errors.push(
              `Event #${i}: SSE event "${evt.event}" does not match JSON type "${parsed.type}".`
            );
          }
          if (parsed.type === 'content_block_delta') {
            if (parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string') {
              textParts.push(parsed.delta.text);
            } else if (
              parsed.delta?.type === 'thinking_delta' &&
              typeof parsed.delta.thinking === 'string'
            ) {
              thinkingParts.push(parsed.delta.thinking);
            }
          }
        } catch (err) {
          errors.push(`Event #${i}: invalid JSON payload (${(err as Error).message}).`);
        }
      }

      if (!sawStart) errors.push('Missing "message_start" event.');
      if (!sawStop && !sawError) {
        errors.push('Missing terminal "message_stop" (or "error") event.');
      }
      if (sawError && !sawStop) {
        warnings.push('Stream terminated via mid-stream "error" event without "message_stop".');
      }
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
    ...(thinkingParts.length > 0 ? { reconstructedThinking: thinkingParts.join('') } : {}),
  };
}
