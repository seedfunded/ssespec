# ssespec

Zero-dependency **Server-Sent Events (`text/event-stream`)** parser, resilient auto-reconnecting client, mock/chaos server, header-redacting record/replay proxy, and CI conformance harness for **OpenAI (Chat + Responses API)**, **Anthropic (text, thinking, tool-use, error)**, **Gemini**, **MCP Streamable HTTP**, and standard **WHATWG `EventSource`** streams.

Built strictly on Web Streams (`ReadableStream`, `TransformStream`, `TextDecoder`) — zero runtime dependencies, strict TypeScript, dual ESM + CommonJS, running identically in **Node 20+, Bun, Deno, Cloudflare Workers, and Next.js Edge**.

## Install

```bash
npm install ssespec
```

Or run the CLI directly with zero install:

```bash
npx ssespec --help
```

## SDK Quick Start

### 1. Resilient auto-reconnecting SSE client (`connectSSE`)

Unlike browser `EventSource`, `connectSSE` supports `POST`, custom `Authorization` headers, `AbortSignal`, automatic `Last-Event-ID` resumption, server-driven `retry:` backoff, `HTTP 204` stop semantics, and `Mcp-Session-Id` forwarding:

```ts
import { connectSSE } from "ssespec";

for await (const event of connectSSE("http://127.0.0.1:4040/mcp", {
  method: "POST",
  headers: { Authorization: "Bearer " + process.env.API_KEY },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
  maxRetries: 5,
  stopOn: (e) => e.data === "[DONE]",
})) {
  console.log(event.id, event.event, event.data);
}
```

### 2. Parse & validate any `fetch` SSE stream

```ts
import { parseSSEStream, validateSSEStream } from "ssespec";

const res = await fetch("http://127.0.0.1:4040");
const events = [];

for await (const event of parseSSEStream(res.body!)) {
  events.push(event);
}

const report = validateSSEStream("openai-responses", events);
console.log(report.valid, report.reconstructedText);
```

### 3. Offline Chaos Mock Server with smart drop-and-resume

```ts
import { startMockSSEServer, probeSSEEndpoint } from "ssespec";

const server = await startMockSSEServer({
  preset: "mcp",
  mcpSessionId: "sess-01",
  supportResumption: true,
  chaos: { dropAfterEvents: 3, randomSplitMaxBytes: 4, seed: 42, prependBom: true },
});

const result = await probeSSEEndpoint({ url: server.url, preset: "mcp", testResumption: true });
console.log(result.passed, result.checks);
await server.close();
```

### 4. Zero-port in-memory `Response` mocking (Vitest / Jest / Edge / Workers)

```ts
import { createSSEResponse } from "ssespec";

// Mock fetch() in unit tests without opening any TCP ports
const response = createSSEResponse("openai-responses", {
  chaos: { splitBytes: 1, prependBom: true },
  fixtureOptions: { includeUtf8: true },
});
```

### 5. Typed JSON streaming (`parseSSEJson`) + zombie-stream watchdog (`idleTimeoutMs`)

```ts
import { connectSSE, parseSSEJson } from "ssespec";

const stream = connectSSE("http://127.0.0.1:4040", {
  idleTimeoutMs: 15000, // aborts stalled zombie connections and reconnects with Last-Event-ID
  maxRetries: 5,
});

for await (const { event, data } of parseSSEJson<{ delta?: string }>(stream)) {
  console.log(event, data.delta);
}
```

## Security & Reliability Guarantees

- **O(N) bounded parser (`limits`):** Fragment-array line buffering prevents O(N^2) blowups on large multi-chunk frames; default `maxLineLength` (1 MiB), `maxDataFields` (100k), and `maxEventSize` (16 MiB) defend against unbounded memory DoS.
- **Safe recording proxy:** Strict same-origin relative-path enforcement blocks open-proxy SSRF, bounds request body size, and automatically redacts both sensitive headers and query secrets (`?key=`, `?api_key=`, `?token=`).
- **Fail-fast client (`connectSSE`):** Validates `Content-Type: text/event-stream`, rejects CR/LF/NULL in `lastEventId`, respects `Retry-After` on HTTP 429/503, and exposes `onOpen(response)`.

## CLI Usage (`npx ssespec`)

```bash
# Mock an OpenAI Responses API or Anthropic thinking stream with 1-byte chaos & UTF-8
npx ssespec serve --preset openai-responses --port 4040 --split-bytes 1 --utf8
npx ssespec serve --preset anthropic --anthropic-mode thinking --port 4040

# Probe a live SSE endpoint with curl-style -H headers, Last-Event-ID resumption & JUnit XML
npx ssespec probe http://127.0.0.1:4040 --preset mcp -H "Authorization: Bearer tok" --resume --junit report.xml

# Record a live LLM/MCP SSE stream (Authorization, API keys & Cookies auto-redacted)
npx ssespec record --upstream https://api.anthropic.com --out fixtures/claude.sse.jsonl --port 4041

# Inspect a recorded cassette (timing, byte counts, preset validation & reconstructed text)
npx ssespec inspect fixtures/claude.sse.jsonl --preset anthropic

# Replay deterministically in CI at instant speed with 1-byte chaos fragmentation
npx ssespec replay fixtures/claude.sse.jsonl --port 4042 --speed 0 --split-bytes 1
```

## Supported Protocol Presets

| Preset | Wire Contract Validated |
| :--- | :--- |
| **`openai`** | `chat.completion.chunk` JSON deltas, `finish_reason`, and terminal `data: [DONE]` sentinel |
| **`openai-responses`** | `response.created`, `response.output_text.delta`, `response.completed`, and monotonic `sequence_number` |
| **`anthropic`** | `message_start`, `text_delta`, `thinking_delta`, `input_json_delta`, `ping`, `message_stop`, and terminal `error` |
| **`gemini`** | `candidates[].content.parts[].text` JSON frames and `finishReason` |
| **`mcp`** | Streamable HTTP JSON-RPC 2.0 notifications/results, `Mcp-Session-Id`, and `Last-Event-ID` resumption |
| **`generic`** | Standard WHATWG HTML 9.2.6 `EventSource` framing |

## Reusable GitHub Action

```yaml
- name: Validate SSE endpoint
  uses: seedfunded/ssespec@v1
  with:
    url: http://127.0.0.1:4040/mcp
    preset: mcp
    junit: ssespec-junit.xml
```

## Benchmarks

Measured with `npm run bench` (5,000 streams per preset, Node v26.13.1, Apple M5):

| Preset | Events/sec | Throughput | 1-Byte Chaos |
| :--- | :--- | :--- | :--- |
| **anthropic** | 3,352,654 evt/s | 367.9 MB/s | 107,212 evt/s |
| **generic** | 3,247,757 evt/s | 113.7 MB/s | 167,464 evt/s |
| **openai** | 2,596,661 evt/s | 419.2 MB/s | 84,228 evt/s |
| **mcp** | 2,517,946 evt/s | 334.8 MB/s | 94,696 evt/s |
| **openai-responses** | 2,167,483 evt/s | 401.7 MB/s | 61,512 evt/s |
| **gemini** | 2,159,599 evt/s | 440.7 MB/s | 60,473 evt/s |

## License

MIT © 2026 ([@seedfunded](https://github.com/seedfunded))
