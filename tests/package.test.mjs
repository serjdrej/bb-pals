import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('npm packs the BB bundles, architect skill and pinned prebuild inputs from a built checkout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bb-assistants-pack-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const required = ['dist/server.js', 'dist/app.js', 'dist/app.css', 'skills/assistant-architect/SKILL.md',
    'automation/bb-watch.mjs', 'scripts/check-watch-sha.mjs', 'tests/data/bb-watch-v0.4.txt', 'tests/data/bb-watch-v0.5.0.txt'];
  for (const file of ['package.json', '.gitignore'])
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  for (const file of [...required, 'automation/bb-watch-memory.json']) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
  const [pack] = JSON.parse(execSync('npm pack --dry-run --ignore-scripts --json', { cwd, encoding: 'utf8' }));
  const files = new Set(pack.files.map(file => file.path));
  for (const file of required) assert.ok(files.has(file), file);
  assert.equal(files.has('automation/bb-watch-memory.json'), false);
});
