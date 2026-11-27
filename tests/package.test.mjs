import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('package and both lockfile entries use the Pals name and version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  for (const manifest of [pkg, lock, lock.packages['']]) {
    assert.equal(manifest.name, 'bb-plugin-bb-pals');
    assert.equal(manifest.version, '0.6.4');
  }
  assert.equal(pkg.bb.name, 'Pals');
  assert.equal(Object.hasOwn(pkg.scripts, 'prebuild'), false);
});

test('npm packs the Pals bundles, evaluator and architect skill', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bb-pals-pack-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const required = ['dist/server.js', 'dist/app.js', 'dist/app.css', 'skills/assistant-architect/SKILL.md',
    'watch-evaluator.ts', 'mention-provider.ts'];
  const excluded = ['automation/bb-watch.mjs', 'automation/bb-watch.d.mts', 'scripts/check-watch-sha.mjs',
    'automation/bb-watch-memory.json', 'tests/data/bb-watch-v0.4.txt', 'tests/data/bb-watch-v0.5.0.txt',
    'tests/mention-provider.test.mjs'];
  for (const file of ['package.json', '.gitignore'])
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  for (const file of [...required, ...excluded]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
  const [pack] = JSON.parse(execSync('npm pack --dry-run --ignore-scripts --json', { cwd, encoding: 'utf8' }));
  assert.equal(pack.filename, 'bb-plugin-bb-pals-0.6.4.tgz');
  const files = new Set(pack.files.map(file => file.path));
  for (const file of required) assert.ok(files.has(file), file);
  for (const file of excluded) assert.ok(!files.has(file), file);
  assert.deepEqual([...files].filter(file => file.startsWith('dist/')).sort(), ['dist/app.css', 'dist/app.js', 'dist/server.js']);
});
