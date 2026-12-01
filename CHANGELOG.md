# Changelog

All notable changes to `ssespec` are documented in this file.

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
