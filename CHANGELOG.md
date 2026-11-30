# Changelog

All notable changes to `ssespec` are documented in this file.

## [1.0.0] - 2026-11-30

### Added
- Spec-compliant WHATWG HTML 9.2.6 incremental SSE (`text/event-stream`) parser, Web `TransformStream`, async generator, and wire encoder (`createSSEParser`, `parseSSEStream`, `createSSETransformStream`, `encodeSSEEvent`).
- Built-in offline fixtures and protocol validators for **OpenAI**, **Anthropic**, **Gemini**, **MCP Streamable HTTP** (JSON-RPC 2.0 + `Last-Event-ID`), and **Generic EventSource**.
- Deterministic chaos engine (`createChaosSSEStream`, `sliceIntoChaosChunks`) supporting 1-byte/random fragmentation, mid-UTF-8 emoji splits, UTF-8 BOM injection, mixed `\r\n`/`\r`/`\n` endings, keepalive floods, duplicate IDs, early drops, and malformed JSON.
- Live SSE endpoint prober (`probeSSEEndpoint`) with `Last-Event-ID` resumption verification and JUnit XML reporting (`formatProbeJUnit`).
- Header-redacting SSE record/replay proxy (`startRecordProxy`, `startReplayServer`) storing `.sse.jsonl` cassettes with automatic redaction of `Authorization`, API keys, and cookies.
- CLI (`npx ssespec serve | probe | record | replay | fixture`) and reusable GitHub Action (`uses: seedfunded/ssespec@v1`).
- Dual ESM + CommonJS build with zero runtime dependencies.
