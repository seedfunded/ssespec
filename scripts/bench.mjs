import { performance } from 'node:perf_hooks';
import {
  createSSEFixture,
  createSSEParser,
  encodeSSEStream,
  sliceIntoChaosChunks,
} from '../dist/esm/index.js';

const ITERATIONS = 5000;
const encoder = new TextEncoder();

const presets = ['generic', 'openai', 'openai-responses', 'anthropic', 'gemini', 'mcp'];

console.log(`ssespec benchmark (${ITERATIONS} streams per preset, Node ${process.version})\n`);
console.log('| Preset | Events/sec | Throughput (MB/s) | 1-Byte Chaos (events/sec) |');
console.log('| :--- | :--- | :--- | :--- |');

for (const preset of presets) {
  const fixture = createSSEFixture(preset, { includeUtf8: true });
  const wire = encodeSSEStream(fixture);
  const bytes = encoder.encode(wire);
  const eventsPerStream = fixture.length;

  // Normal single-chunk throughput
  let count = 0;
  const t0 = performance.now();
  for (let i = 0; i < ITERATIONS; i++) {
    const parser = createSSEParser({
      onEvent: () => {
        count++;
      },
    });
    parser.feed(bytes);
    parser.flush();
  }
  const elapsedSec = (performance.now() - t0) / 1000;
  const eventsPerSec = Math.round(count / elapsedSec);
  const mbPerSec = ((bytes.byteLength * ITERATIONS) / (1024 * 1024) / elapsedSec).toFixed(1);

  // 1-byte chunked chaos throughput (fewer iterations because 1 byte per call)
  const chaosIters = 100;
  const oneByteChunks = sliceIntoChaosChunks(bytes, { splitBytes: 1 });
  let chaosCount = 0;
  const c0 = performance.now();
  for (let i = 0; i < chaosIters; i++) {
    const parser = createSSEParser({
      onEvent: () => {
        chaosCount++;
      },
    });
    for (const chunk of oneByteChunks) {
      parser.feed(chunk);
    }
    parser.flush();
  }
  const chaosSec = (performance.now() - c0) / 1000;
  const chaosEventsPerSec = Math.round(chaosCount / chaosSec);

  console.log(
    `| **${preset}** | ${eventsPerSec.toLocaleString()} evt/s | ${mbPerSec} MB/s | ${chaosEventsPerSec.toLocaleString()} evt/s |`
  );
}
