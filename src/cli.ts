import { writeFile } from 'node:fs/promises';
import { formatProbeJUnit, probeSSEEndpoint } from './chaos/index.js';
import { encodeSSEStream } from './parser/index.js';
import { createSSEFixture, isSupportedPreset, SUPPORTED_PRESETS } from './presets/index.js';
import { startRecordProxy, startReplayServer } from './recorder/index.js';
import { startMockSSEServer } from './server/index.js';
import type { ChaosFaultConfig, SSEPresetName } from './types.js';

const HELP = `ssespec — Zero-dependency SSE (text/event-stream) mock, record/replay & chaos CLI

Usage:
  ssespec serve   [options]             Start an offline SSE mock & chaos server
  ssespec probe   <url> [options]       Probe & validate a live SSE endpoint
  ssespec record  --upstream <url> --out <file> [options]
                                        Record a live SSE stream (headers auto-redacted)
  ssespec replay  <file> [options]      Replay a recorded .sse.jsonl cassette
  ssespec fixture <preset> [options]    Print a wire-encoded SSE fixture to stdout

Presets:
  generic | openai | anthropic | gemini | mcp

Serve / Replay Chaos Options:
  --preset <name>       Preset fixture (default: generic)
  --port <n>            Port to listen on (default: 4040)
  --host <addr>         Host to bind (default: 127.0.0.1)
  --delay <ms>          Delay between events/chunks in ms (default: 0)
  --speed <mult>        Replay speed multiplier (0 = instant, 1 = realtime, 10 = 10x)
  --split-bytes <n>     Fragment stream into N-byte chunks (e.g. 1 for 1-byte chaos)
  --random-split <max>  Randomize chunk sizes 1..max bytes (deterministic via --seed)
  --seed <n>            Deterministic PRNG seed (default: 42)
  --crlf                Mix \\r\\n, \\r, and \\n line endings
  --bom                 Prepend UTF-8 BOM (0xEF 0xBB 0xBF)
  --keepalive           Inject ': keepalive' comment frames
  --drop-after <n>      Drop stream after N events (tests Last-Event-ID resumption)
  --duplicate <idx>     Duplicate event at 0-based index
  --corrupt-json <idx>  Inject malformed JSON at 0-based index
  --utf8                Include multi-byte UTF-8 / emoji tokens
  --no-resume           Disable Last-Event-ID resumption on mock server

Probe Options:
  --preset <name>       Validate against protocol preset (default: generic)
  --method <GET|POST>   HTTP method (default: GET)
  --headers <json>      JSON object of request headers
  --body <string>       Request body string
  --timeout <ms>        Request timeout in ms (default: 15000)
  --resume              Also verify Last-Event-ID resumption
  --json                Output JSON report
  --junit <file>        Write JUnit XML report to file
`;

function parseArgs(argv: string[]): { positionals: string[]; flags: Map<string, string | boolean> } {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    } else if (token === '-h') {
      flags.set('help', true);
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function getIntFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid integer for --${key}: "${raw}"`);
  }
  return n;
}

function getNumberFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid number for --${key}: "${raw}"`);
  }
  return n;
}

function parsePreset(raw: string | undefined): SSEPresetName {
  const name = raw ?? 'generic';
  if (!isSupportedPreset(name)) {
    throw new Error(
      `Unsupported preset "${name}". Supported presets: ${SUPPORTED_PRESETS.join(', ')}`
    );
  }
  return name;
}

function buildChaosFromFlags(flags: Map<string, string | boolean>): ChaosFaultConfig | undefined {
  const splitBytes = getIntFlag(flags, 'split-bytes');
  const randomSplitMaxBytes = getIntFlag(flags, 'random-split');
  const seed = getIntFlag(flags, 'seed');
  const dropAfterEvents = getIntFlag(flags, 'drop-after');
  const duplicateEventIndex = getIntFlag(flags, 'duplicate');
  const corruptJsonAtIndex = getIntFlag(flags, 'corrupt-json');
  const mixedLineEndings = flags.get('crlf') === true;
  const prependBom = flags.get('bom') === true;
  const injectKeepalives = flags.get('keepalive') === true;

  if (
    splitBytes === undefined &&
    randomSplitMaxBytes === undefined &&
    dropAfterEvents === undefined &&
    duplicateEventIndex === undefined &&
    corruptJsonAtIndex === undefined &&
    !mixedLineEndings &&
    !prependBom &&
    !injectKeepalives
  ) {
    return undefined;
  }

  return {
    ...(splitBytes !== undefined ? { splitBytes } : {}),
    ...(randomSplitMaxBytes !== undefined ? { randomSplitMaxBytes } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(dropAfterEvents !== undefined ? { dropAfterEvents } : {}),
    ...(duplicateEventIndex !== undefined ? { duplicateEventIndex } : {}),
    ...(corruptJsonAtIndex !== undefined ? { corruptJsonAtIndex } : {}),
    ...(mixedLineEndings ? { mixedLineEndings: true } : {}),
    ...(prependBom ? { prependBom: true } : {}),
    ...(injectKeepalives ? { injectKeepalives: true } : {}),
  };
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || flags.get('help') === true) {
    process.stdout.write(HELP);
    return;
  }

  switch (command) {
    case 'fixture': {
      const preset = parsePreset(positionals[1] ?? getStringFlag(flags, 'preset'));
      const includeUtf8 = flags.get('utf8') === true;
      const events = createSSEFixture(preset, { includeUtf8 });
      process.stdout.write(encodeSSEStream(events));
      return;
    }

    case 'serve': {
      const preset = parsePreset(getStringFlag(flags, 'preset'));
      const port = getIntFlag(flags, 'port') ?? 4040;
      const host = getStringFlag(flags, 'host') ?? '127.0.0.1';
      const delayMs = getIntFlag(flags, 'delay') ?? 0;
      const includeUtf8 = flags.get('utf8') === true;
      const chaos = buildChaosFromFlags(flags);
      const supportResumption = flags.get('no-resume') !== true;

      const handle = await startMockSSEServer({
        host,
        port,
        preset,
        events: createSSEFixture(preset, { includeUtf8 }),
        delayMs,
        ...(chaos ? { chaos } : {}),
        supportResumption,
      });

      process.stdout.write(
        `ssespec mock server listening on ${handle.url} (preset=${preset}${chaos ? ', chaos=on' : ''})\n`
      );
      process.stdout.write('Press Ctrl+C to stop.\n');

      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'probe': {
      const url = positionals[1] ?? getStringFlag(flags, 'url');
      if (!url) {
        throw new Error('Missing target URL. Usage: ssespec probe <url> [options]');
      }
      const preset = parsePreset(getStringFlag(flags, 'preset'));
      const methodRaw = (getStringFlag(flags, 'method') ?? 'GET').toUpperCase();
      if (methodRaw !== 'GET' && methodRaw !== 'POST') {
        throw new Error(`Unsupported HTTP method "${methodRaw}". Use GET or POST.`);
      }

      const headersRaw = getStringFlag(flags, 'headers');
      const headers = headersRaw ? (JSON.parse(headersRaw) as Record<string, string>) : undefined;
      const body = getStringFlag(flags, 'body');
      const timeoutMs = getIntFlag(flags, 'timeout') ?? 15000;
      const testResumption = flags.get('resume') === true;

      const result = await probeSSEEndpoint({
        url,
        method: methodRaw,
        ...(headers ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        preset,
        timeoutMs,
        testResumption,
      });

      const junitPath = getStringFlag(flags, 'junit');
      if (junitPath) {
        await writeFile(junitPath, formatProbeJUnit(result), 'utf8');
      }

      if (flags.get('json') === true) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        process.stdout.write(
          `\nssespec probe — ${result.url} (preset=${result.preset}, ${result.durationMs}ms, TTFB=${result.ttfbMs}ms)\n`
        );
        for (const check of result.checks) {
          const badge = check.passed ? 'PASS' : 'FAIL';
          process.stdout.write(`  [${badge}] ${check.name} — ${check.detail}\n`);
        }
        if (result.validation.warnings.length > 0) {
          for (const warn of result.validation.warnings) {
            process.stdout.write(`  [WARN] ${warn}\n`);
          }
        }
        process.stdout.write(
          `\nResult: ${result.passed ? 'PASSED' : 'FAILED'} (${result.eventCount} events, ${result.bytesReceived} bytes)\n`
        );
      }

      if (!result.passed) {
        process.exitCode = 1;
      }
      return;
    }

    case 'record': {
      const upstream = getStringFlag(flags, 'upstream');
      const outputFile = getStringFlag(flags, 'out');
      if (!upstream || !outputFile) {
        throw new Error('Usage: ssespec record --upstream <url> --out <file.sse.jsonl>');
      }
      const port = getIntFlag(flags, 'port') ?? 4041;
      const host = getStringFlag(flags, 'host') ?? '127.0.0.1';
      const redactRaw = getStringFlag(flags, 'redact');
      const redactHeaders = redactRaw ? redactRaw.split(',').map((s) => s.trim()) : undefined;

      const handle = await startRecordProxy({
        upstream,
        outputFile,
        host,
        port,
        ...(redactHeaders ? { redactHeaders } : {}),
      });

      process.stdout.write(
        `ssespec record proxy listening on ${handle.url} -> ${upstream} (saving to ${outputFile})\n`
      );
      process.stdout.write('Sensitive headers (Authorization, API keys, Cookies) are auto-redacted.\n');
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'replay': {
      const inputFile = positionals[1] ?? getStringFlag(flags, 'file');
      if (!inputFile) {
        throw new Error('Missing cassette file. Usage: ssespec replay <file.sse.jsonl> [options]');
      }
      const port = getIntFlag(flags, 'port') ?? 4042;
      const host = getStringFlag(flags, 'host') ?? '127.0.0.1';
      const speed = getNumberFlag(flags, 'speed') ?? 0;
      const chaos = buildChaosFromFlags(flags);

      const handle = await startReplayServer({
        inputFile,
        host,
        port,
        speed,
        ...(chaos ? { chaos } : {}),
      });

      process.stdout.write(
        `ssespec replay server listening on ${handle.url} (cassette=${inputFile}, speed=${speed === 0 ? 'instant' : `${speed}x`})\n`
      );
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run "ssespec --help" for usage.`);
  }
}

main().catch((err) => {
  process.stderr.write(`ssespec error: ${(err as Error).message}\n`);
  process.exit(1);
});
