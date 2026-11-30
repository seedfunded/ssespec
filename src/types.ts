export type SSEPresetName = 'generic' | 'openai' | 'anthropic' | 'gemini' | 'mcp';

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

export interface SSEParserCallbacks {
  onEvent: (event: SSEEvent) => void;
  onComment?: (comment: string) => void;
  onRetry?: (retryMs: number) => void;
}

export interface SSEParser {
  feed(chunk: string | Uint8Array): void;
  flush(): void;
  reset(): void;
  readonly lastEventId: string;
}

export interface PresetFixtureOptions {
  /** Custom tokens/messages to stream. */
  tokens?: string[];
  /** Model name for LLM presets (openai, anthropic, gemini). */
  model?: string;
  /** Base event ID prefix for MCP/generic resumption tests. */
  idPrefix?: string;
  /** Include multi-byte UTF-8 / emoji characters in the stream. */
  includeUtf8?: boolean;
  /** Optional retry hint in milliseconds on the first event. */
  retryMs?: number;
}

export interface PresetValidationResult {
  preset: SSEPresetName;
  valid: boolean;
  eventCount: number;
  errors: string[];
  warnings: string[];
  reconstructedText: string;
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
}

export interface RecorderOptions {
  upstream: string;
  outputFile: string;
  host?: string;
  port?: number;
  /** Extra header names (lowercase) to redact in addition to built-in sensitive headers. */
  redactHeaders?: string[];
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
