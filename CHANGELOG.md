# Changelog

All notable changes to `ssespec` are documented in this file.

## [1.3.0] - 2026-12-04

### Security & Spec Fixes
- **Eliminated `CWE-78` GitHub Actions script injection in `action.yml`:** Passed all composite action inputs (`url`, `preset`, `method`, `headers`, `body`, `timeout-ms`, `max-events`, `resume`, `junit`) through `env:` instead of raw `${{ inputs.* }}` shell interpolation, and added `resume` and `max-events` action inputs.
- **WHATWG 9.2.6 `lastEventIdBuffer` fix (`src/parser/index.ts`):** Separated `lastEventIdBuffer` from committed `lastEventId` so an unterminated `id:` frame at EOF without a blank-line terminator never advances `Last-Event-ID` prematurely.
- **Prototype-pollution guard (`src/recorder/index.ts`, `src/server/index.ts`):** Filtered `__proto__`, `constructor`, and `prototype` keys from dynamic header maps.
- **Fixed `POST` `ECONNRESET` in `startReplayServer` (`src/recorder/index.ts`):** Drained incoming `POST`/`PUT` request bodies before closing the replay response and wrapped the handler in `try/catch`.
- **Dynamic CLI version (`src/cli.ts`):** `ssespec --version` now reads directly from `package.json` so it can never drift.

### Added
- **Zombie / stalled stream watchdog (`idleTimeoutMs`) in `connectSSE()`:** Automatically aborts hung `reader.read()` calls when no bytes (events or keepalives) arrive within `idleTimeoutMs` and reconnects via `Last-Event-ID` (`reason: 'idle-timeout'`).
- **`stallAfterChunks` chaos fault (`src/chaos/index.ts`):** Deterministically stalls a stream mid-flight to test client `idleTimeoutMs` recovery in CI.
- **`parseSSEJson<T>(source, options?)` (`src/parser/index.ts`):** Typed JSON async generator over any `ReadableStream` or `AsyncIterable<SSEEvent>` that automatically skips empty priming frames and `[DONE]` sentinels.

## [1.2.0] - 2026-12-03

### Security & Hardening
- **Bounded SSE parser memory (`CVE-2026-109924` class DoS defense) & O(N) linear scaling:** Replaced `lineBuffer +=` with an O(N) fragment-array buffer (`lineChunks`) to eliminate O(N²) slowdown on large multi-chunk frames, and added configurable `limits` (`maxLineLength`, `maxDataFields`, `maxEventSize`) to `createSSEParser`, `parseSSEText`, `parseSSEStream`, and `createSSETransformStream`.
- **Blocked open-proxy SSRF bypass in `startRecordProxy`:** Enforced strict relative-path and same-origin validation against `options.upstream`, rejecting absolute/protocol-relative URLs (`https://evil.com`, `//evil.com`) with HTTP `400`, plus a configurable `maxRequestBodyBytes` cap (HTTP `413`).
- **Query-string secret redaction (`redactUrlQuerySecrets`):** Automatically redacts `?key=`, `?api_key=`, `?token=`, `?secret=`, and `?auth=` query parameters before saving `.sse.jsonl` cassettes (prevents Gemini API key leaks in recordings).
- **Hardened `connectSSE()`:** Eliminated `lastEventId` CRLF injection vector via validated `initialLastEventId`, added default `Content-Type: text/event-stream` validation (fails fast on HTML error/login pages), and added `Retry-After` header support on HTTP `429`/`503`.

### Added
- **`createSSEResponse(eventsOrPreset, options)`:** Zero-port Web `Response` factory for in-memory `fetch` mocking in Vitest, Jest, MSW, Cloudflare Workers, and Edge tests.
- **`onOpen(response)` lifecycle hook** on `connectSSE()` for inspecting HTTP status and headers before consuming events.
- **`handle.requests` inspection array** on `startMockSSEServer()` so tests can assert exact client methods, headers (`Last-Event-ID`, `Mcp-Session-Id`), and POST bodies.
- **CLI polish:** Added `-v`/`--version`, `--flag=value` syntax support, and `--max-events <n>` on `ssespec probe`.

### Fixed
- Fixed `openai-responses` fixture event name mismatch (`response.content_block.added` -> `response.content_part.added`) and enforced `event === JSON type` validation in `validateSSEStream('openai-responses', ...)`.
- Added `server.closeAllConnections()` to `startMockSSEServer`, `startRecordProxy`, and `startReplayServer` so keep-alive sockets never hang test teardown.

## [1.1.0] - 2026-12-01

### Added
- **`connectSSE(url, options)`** resilient, zero-dependency `fetch`-based SSE client (`Node 20+ / Bun / Deno / Edge / Browsers`) supporting `POST` + custom headers + `AbortSignal`, automatic `Last-Event-ID` reconnection, server-driven `retry:` backoff, `HTTP 204` stop-reconnecting semantics, `Mcp-Session-Id` header forwarding, and logical `stopOn(event)` termination.
- **`openai-responses` preset & validator** (`response.created`, `response.output_item.added`, `response.output_text.delta`, `response.output_text.done`, `response.completed`) with `sequence_number` ordering verification.
- **Anthropic `thinking`, `tool-use`, and `error` modes** (`--anthropic-mode thinking|tool-use|error`) supporting `thinking_delta`, `signature_delta`, `input_json_delta`, and terminal `event: error`.
- **`inspectCassette()` & `npx ssespec inspect <file.sse.jsonl>`** to summarize cassette metadata, chunk timing, byte counts, and reconstructed text/thinking.
- **Curl-style `-H "Key: Value"`** repeatable header flag on `ssespec probe` and `--mcp-session <id>` on `ssespec serve`.

### Fixed
- `startMockSSEServer` now applies `chaos.dropAfterEvents` only to the initial connection when `supportResumption` is enabled, so `Last-Event-ID` reconnects deliver the remaining stream cleanly.

## [1.0.0] - 2026-11-30

### Added
- Spec-compliant WHATWG HTML 9.2.6 incremental SSE (`text/event-stream`) parser, Web `TransformStream`, async generator, and wire encoder (`createSSEParser`, `parseSSEStream`, `createSSETransformStream`, `encodeSSEEvent`).
- Built-in offline fixtures and protocol validators for **OpenAI**, **Anthropic**, **Gemini**, **MCP Streamable HTTP** (JSON-RPC 2.0 + `Last-Event-ID`), and **Generic EventSource**.
- Deterministic chaos engine (`createChaosSSEStream`, `sliceIntoChaosChunks`) supporting 1-byte/random fragmentation, mid-UTF-8 emoji splits, UTF-8 BOM injection, mixed `\r\n`/`\r`/`\n` endings, keepalive floods, duplicate IDs, early drops, and malformed JSON.
- Live SSE endpoint prober (`probeSSEEndpoint`) with `Last-Event-ID` resumption verification and JUnit XML reporting (`formatProbeJUnit`).
- Header-redacting SSE record/replay proxy (`startRecordProxy`, `startReplayServer`) storing `.sse.jsonl` cassettes with automatic redaction of `Authorization`, API keys, and cookies.
- CLI (`npx ssespec serve | probe | record | replay | fixture`) and reusable GitHub Action (`uses: seedfunded/ssespec@v1`).
- Dual ESM + CommonJS build with zero runtime dependencies.
