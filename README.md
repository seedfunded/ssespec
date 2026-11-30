# ssespec

Zero-dependency **Server-Sent Events (`text/event-stream`)** parser, mock/chaos server, header-redacting record/replay proxy, and CI conformance harness for **OpenAI**, **Anthropic**, **Gemini**, **MCP Streamable HTTP**, and standard **WHATWG `EventSource`** streams.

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

### Parse any `fetch` SSE stream (Node 20+ / Edge / Workers)

```ts
import { parseSSEStream, validateSSEStream } from "ssespec";

const res = await fetch("http://127.0.0.1:4040");
const events = [];

for await (const event of parseSSEStream(res.body!)) {
  events.push(event);
}

const report = validateSSEStream("openai", events);
console.log(report.valid, report.reconstructedText);
```

### Spin up an offline Chaos Mock Server in tests

```ts
import { startMockSSEServer, probeSSEEndpoint } from "ssespec";

const server = await startMockSSEServer({
  preset: "mcp",
  supportResumption: true,
  chaos: {
    randomSplitMaxBytes: 4,
    seed: 42,
    prependBom: true,
    mixedLineEndings: true,
    injectKeepalives: true,
  },
});

const result = await probeSSEEndpoint({
  url: server.url,
  preset: "mcp",
  testResumption: true,
});

console.log(result.passed, result.checks);
await server.close();
```

## CLI Usage (`npx ssespec`)

```bash
# Mock an OpenAI streaming endpoint with 1-byte chunk fragmentation & UTF-8
npx ssespec serve --preset openai --port 4040 --split-bytes 1 --utf8

# Probe & validate a live MCP Streamable HTTP endpoint (with Last-Event-ID resumption + JUnit XML)
npx ssespec probe http://127.0.0.1:4040 --preset mcp --resume --junit ssespec-report.xml

# Record a live LLM/MCP SSE stream (Authorization, API keys & Cookies auto-redacted)
npx ssespec record --upstream https://api.anthropic.com --out fixtures/claude.sse.jsonl --port 4041

# Replay deterministically in CI at instant speed with 1-byte chaos fragmentation
npx ssespec replay fixtures/claude.sse.jsonl --port 4042 --speed 0 --split-bytes 1

# Print a wire-encoded fixture to stdout
npx ssespec fixture anthropic --utf8
```

## Supported Protocol Presets

| Preset | Wire Contract Validated |
| :--- | :--- |
| **`openai`** | `chat.completion.chunk` JSON deltas, `finish_reason`, and terminal `data: [DONE]` sentinel |
| **`anthropic`** | `message_start`, `content_block_start`, `ping`, `content_block_delta` (`text_delta`), `message_delta`, `message_stop` |
| **`gemini`** | `candidates[].content.parts[].text` JSON frames and `finishReason` |
| **`mcp`** | Streamable HTTP JSON-RPC 2.0 notifications/results, priming events, and `Last-Event-ID` resumption |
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
| **generic** | 3,229,105 evt/s | 113.1 MB/s | 166,493 evt/s |
| **anthropic** | 2,969,138 evt/s | 325.9 MB/s | 103,304 evt/s |
| **mcp** | 2,690,094 evt/s | 357.7 MB/s | 96,094 evt/s |
| **openai** | 2,548,626 evt/s | 411.5 MB/s | 84,893 evt/s |
| **gemini** | 2,230,223 evt/s | 455.2 MB/s | 55,680 evt/s |

## License

MIT © 2026 ([@seedfunded](https://github.com/seedfunded))
