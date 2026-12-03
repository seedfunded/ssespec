export type SSEPresetName =
  | 'generic'
  | 'openai'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'
  | 'mcp';

export interface SSEEvent {
  /** Event type (defaults to 'message' per WHATWG spec). */
  event: string;
  /** Payload data with multi-line data: fields joined by '\n'. */
  data: string;
  /** Last event ID string (empty string if never set). */
  id: string;
  /** Optional reconnection time in milliseconds if a valid retry: field was present. */
  retry?: number;
}

export interface SSEEventInput {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
  comment?: string;
}

export interface SSEParserLimits {
  /** Maximum characters allowed in a single unfinished SSE line (default: 1 MiB). */
  maxLineLength?: number;
  /** Maximum number of `data:` lines buffered in a single event before dispatch (default: 100,000). */
  maxDataFields?: number;
  /** Maximum total characters buffered in a single event payload (default: 16 MiB). */
  maxEventSize?: number;
}

export interface SSEParserCallbacks {
  onEvent: (event: SSEEvent) => void;
  onComment?: (comment: string) => void;
  onRetry?: (retryMs: number) => void;
  /** Optional initial Last-Event-ID value (validated against CR/LF/NULL). */
  initialLastEventId?: string;
  /** Memory safety limits to prevent CVE-2026-109924-style unbounded parser DoS. */
  limits?: SSEParserLimits;
}

export interface SSEParser {
  feed(chunk: string | Uint8Array): void;
  flush(): void;
  reset(): void;
  readonly lastEventId: string;
}

export interface SSEJsonEvent<T = unknown> {
  /** Original parsed SSE frame metadata (`event`, `id`, `retry`, raw `data`). */
  raw: SSEEvent;
  /** Event type (shortcut for `raw.event`). */
  event: string;
  /** Event ID (shortcut for `raw.id`). */
  id: string;
  /** JSON-parsed payload. */
  data: T;
}

export interface ParseSSEJsonOptions {
  /** Skip empty `data` frames (such as MCP priming events) instead of throwing (default: true). */
  skipEmpty?: boolean;
  /** Sentinel strings to skip/terminate on (default: `['[DONE]']`). */
  sentinels?: readonly string[];
  /** Optional custom handler when a frame contains invalid JSON (rethrows if omitted). */
  onInvalidJson?: (error: Error, raw: SSEEvent) => void;
  /** Memory safety limits when passing a raw ReadableStream. */
  limits?: SSEParserLimits;
}

export interface PresetFixtureOptions {
  /** Custom tokens/messages to stream. */
  tokens?: string[];
  /** Model name for LLM presets (openai, openai-responses, anthropic, gemini). */
  model?: string;
  /** Base event ID prefix for MCP/generic resumption tests. */
  idPrefix?: string;
  /** Include multi-byte UTF-8 / emoji characters in the stream. */
  includeUtf8?: boolean;
  /** Optional retry hint in milliseconds on the first event. */
  retryMs?: number;
  /** Optional Anthropic stream variant: 'text' (default), 'thinking', 'tool-use', or 'error'. */
  anthropicMode?: 'text' | 'thinking' | 'tool-use' | 'error';
}

export interface PresetValidationResult {
  preset: SSEPresetName;
  valid: boolean;
  eventCount: number;
  errors: string[];
  warnings: string[];
  reconstructedText: string;
  /** Reconstructed extended-thinking text (when present in Anthropic/reasoning streams). */
  reconstructedThinking?: string;
}

export type ChaosFaultType =
  | 'split-1byte'
  | 'split-random'
  | 'split-utf8'
  | 'crlf-mixed'
  | 'bom-prefix'
  | 'keepalive-flood'
  | 'duplicate-id'
  | 'jitter'
  | 'drop-after'
  | 'malformed-json';

export interface ChaosFaultConfig {
  /** Split output into 1-byte chunks. */
  splitBytes?: number;
  /** Split output into pseudo-random chunk sizes (1..maxChunkBytes) using deterministic seed. */
  randomSplitMaxBytes?: number;
  /** Deterministic PRNG seed for reproducible chaos runs. */
  seed?: number;
  /** Mix \r\n, \r, and \n line endings across frames. */
  mixedLineEndings?: boolean;
  /** Prepend a UTF-8 BOM (0xEF 0xBB 0xBF) to the first chunk. */
  prependBom?: boolean;
  /** Inject SSE comment keepalive lines (': keepalive\n\n') between frames. */
  injectKeepalives?: boolean;
  /** Delay range [minMs, maxMs] between chunks. */
  jitterMs?: [number, number];
  /** Abort/close the stream early after N events (tests Last-Event-ID resumption). */
  dropAfterEvents?: number;
  /** Duplicate the Nth event (0-based) to test client idempotency. */
  duplicateEventIndex?: number;
  /** Inject a malformed non-JSON data frame at the given 0-based index. */
  corruptJsonAtIndex?: number;
  /** Stall the stream mid-flight after N emitted chunks for `durationMs` (tests idleTimeoutMs). */
  stallAfterChunks?: { after: number; durationMs: number };
}

export interface CreateSSEResponseOptions {
  /** HTTP status code (default: 200). */
  status?: number;
  /** Extra HTTP response headers (merged over standard SSE headers). */
  headers?: Record<string, string>;
  /** Optional chaos mutations/fragmentation applied to the response stream. */
  chaos?: ChaosFaultConfig;
  /** Optional preset fixture options when passing a preset name. */
  fixtureOptions?: PresetFixtureOptions;
  /** Optional Mcp-Session-Id response header. */
  mcpSessionId?: string;
}

export interface ProbeOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  preset?: SSEPresetName;
  timeoutMs?: number;
  maxEvents?: number;
  /** Test Last-Event-ID resumption by sending a second request with the last seen ID. */
  testResumption?: boolean;
}

export interface ProbeCheck {
  name: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

export interface ProbeResult {
  url: string;
  preset: SSEPresetName;
  passed: boolean;
  statusCode: number;
  contentType: string;
  mcpSessionId?: string;
  eventCount: number;
  commentCount: number;
  bytesReceived: number;
  durationMs: number;
  ttfbMs: number;
  lastEventId: string;
  checks: ProbeCheck[];
  validation: PresetValidationResult;
  events: SSEEvent[];
}

export interface ConnectSSEOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Maximum number of reconnect attempts after initial connection (default: 5). */
  maxRetries?: number;
  /** Initial/default reconnect delay in ms before server sends `retry:` (default: 1000). */
  initialRetryMs?: number;
  /** Maximum backoff delay in ms when exponential backoff is used (default: 30000). */
  maxRetryMs?: number;
  /** Optional initial Last-Event-ID to send on the first request. */
  lastEventId?: string;
  /** Abort and reconnect if no bytes (events or keepalive comments) arrive within this many ms. */
  idleTimeoutMs?: number;
  /** Require `Content-Type: text/event-stream` on 2xx responses (default: true). */
  validateContentType?: boolean;
  /** Memory safety limits forwarded to the internal SSE parser. */
  parserLimits?: SSEParserLimits;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Lifecycle hook called when an HTTP response is received (before reading events). */
  onOpen?: (response: Response) => void | Promise<void>;
  /** Return true when the stream has reached a logical terminal event and should NOT reconnect. */
  stopOn?: (event: SSEEvent) => boolean;
  /** Called whenever a reconnect attempt is scheduled. */
  onReconnect?: (info: { attempt: number; delayMs: number; lastEventId: string; reason: string }) => void;
  /** Called when an SSE comment (`: ...`) is received. */
  onComment?: (comment: string) => void;
  /** Called when `Mcp-Session-Id` header is received from the server. */
  onSessionId?: (sessionId: string) => void;
}

export interface CassetteHeaderRecord {
  type: 'meta';
  version: 1;
  recordedAt: string;
  method: string;
  path: string;
  statusCode: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
}

export interface CassetteChunkRecord {
  type: 'chunk';
  /** Milliseconds elapsed since stream start. */
  offsetMs: number;
  /** Base64-encoded raw chunk bytes (preserves exact UTF-8 & chunk boundaries). */
  dataBase64: string;
}

export type CassetteRecord = CassetteHeaderRecord | CassetteChunkRecord;

export interface CassetteInspection {
  method: string;
  path: string;
  statusCode: number;
  recordedAt: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  chunkCount: number;
  totalBytes: number;
  durationMs: number;
  eventCount: number;
  commentCount: number;
  lastEventId: string;
  events: SSEEvent[];
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface MockServerOptions {
  host?: string;
  port?: number;
  preset?: SSEPresetName;
  events?: SSEEventInput[];
  /** Milliseconds delay between emitted events. */
  delayMs?: number;
  /** Optional chaos faults applied to emitted SSE streams. */
  chaos?: ChaosFaultConfig;
  /** Support Last-Event-ID resumption automatically when client reconnects. */
  supportResumption?: boolean;
  /** Optional Mcp-Session-Id header to emit on responses. */
  mcpSessionId?: string;
}

export interface RecorderOptions {
  upstream: string;
  outputFile: string;
  host?: string;
  port?: number;
  /** Extra header names (lowercase) to redact in addition to built-in sensitive headers. */
  redactHeaders?: string[];
  /** Maximum request body bytes accepted by the proxy (default: 10 MiB). */
  maxRequestBodyBytes?: number;
}

export interface ReplayerOptions {
  inputFile: string;
  host?: string;
  port?: number;
  /** Playback speed multiplier (e.g. 1 = realtime, 10 = 10x faster, 0 = instant). */
  speed?: number;
  /** Optional chaos faults layered on top of the recorded cassette. */
  chaos?: ChaosFaultConfig;
}
