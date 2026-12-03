import { readdirSync, readFileSync, writeFileSync, unlinkSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name.endsWith('.js')) {
      const content = readFileSync(full, 'utf8').replace(
        /require\("(\.[^"]+)\.js"\)/g,
        'require("$1.cjs")'
      );
      const next = full.slice(0, -3) + '.cjs';
      writeFileSync(next, content, 'utf8');
      unlinkSync(full);
    }
  }
}

const cjsRoot = join(process.cwd(), 'dist', 'cjs');
if (existsSync(cjsRoot)) {
  walk(cjsRoot);
}

const cliPath = join(process.cwd(), 'dist', 'esm', 'cli.js');
if (existsSync(cliPath)) {
  const raw = readFileSync(cliPath, 'utf8');
  if (!raw.startsWith('#!/usr/bin/env node')) {
    writeFileSync(cliPath, '#!/usr/bin/env node\n' + raw, 'utf8');
  }
  if (process.platform !== 'win32') {
    chmodSync(cliPath, 0o755);
  }
}
