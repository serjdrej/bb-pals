import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { configSha, currentSha, legacySha } from '../watch-service.ts';

for (const [path, expected] of [
  ['../tests/data/bb-watch-v0.4.txt', legacySha],
  ['../tests/data/bb-watch-v0.5.0.txt', configSha],
  ['../automation/bb-watch.mjs', currentSha],
]) {
  const bytes = readFileSync(new URL(path, import.meta.url));
  assert.ok(!bytes.includes(13), `${path} must use LF line endings`);
  assert.equal(hash('sha256', bytes), expected, `${path} differs from the approved SHA-256`);
}
