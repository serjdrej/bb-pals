import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundles = ['dist/app.css', 'dist/app.js', 'dist/server.js'];
const pack = cwd => JSON.parse(execSync('npm pack --dry-run --ignore-scripts --json', { cwd, encoding: 'utf8' }))[0];

test('package and both lockfile entries use the Pals name and version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  for (const manifest of [pkg, lock, lock.packages['']]) {
    assert.equal(manifest.name, 'bb-plugin-bb-pals');
    assert.equal(manifest.version, '1.0.3');
  }
  assert.equal(pkg.license, 'MIT');
  assert.equal(lock.packages[''].license, pkg.license);
  assert.equal(pkg.bb.name, 'Pals');
  assert.equal(Object.hasOwn(pkg.scripts, 'prebuild'), false);
});

test('npm files rules include declared paths and exclude development files', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bb-pals-pack-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const required = ['LICENSE', 'README.md', 'CHANGELOG.md', 'PLUGIN_OVERVIEW.md', 'dist/sample.js', 'skills/assistant-architect/SKILL.md', 'skills/pals-cli/SKILL.md',
    'watch-evaluator.ts', 'mention-provider.ts'];
  const excluded = ['automation/bb-watch.mjs', 'automation/bb-watch.d.mts', 'scripts/check-watch-sha.mjs',
    'automation/bb-watch-memory.json', 'tests/data/bb-watch-v0.4.txt', 'tests/data/bb-watch-v0.5.0.txt',
    'tests/mention-provider.test.mjs', 'docs/pals-studio-calm.png', 'dist/server.js.map'];
  for (const file of ['package.json', '.gitignore'])
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  for (const file of [...required, ...excluded]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
  const result = pack(cwd);
  assert.equal(result.filename, 'bb-plugin-bb-pals-1.0.3.tgz');
  const files = new Set(result.files.map(file => file.path));
  for (const file of required) assert.ok(files.has(file), file);
  for (const file of excluded) assert.ok(!files.has(file), file);
});

test('both bundled skills exist with the expected names and descriptions', () => {
  for (const [skill, description] of [
    ['assistant-architect', 'Conduct a BB interview'],
    ['pals-cli', 'Create and manage Pals assistants'],
  ]) {
    const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), 'utf8');
    const lines = text.split(/\r?\n/);
    assert.equal(lines[0], '---', skill);
    assert.equal(lines[1], `name: ${skill}`, skill);

    assert.ok(text.includes(description), skill);
  }
});

test('real build artifacts are nonempty and pack without test files', {
  skip: process.env.REQUIRE_DIST !== '1' && !existsSync(join(root, 'dist')) && 'Run npm run build first',
}, () => {
  const result = pack(root);
  assert.equal(result.filename, 'bb-plugin-bb-pals-1.0.3.tgz');
  const files = result.files.map(file => file.path);
  for (const file of [...bundles, 'PLUGIN_OVERVIEW.md']) {
    assert.ok(files.includes(file), file);
    assert.ok(statSync(join(root, file)).size > 0, file);
  }
  assert.ok(!files.some(file => file.endsWith('.png')));
  assert.ok(!files.some(file => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^.]+$/.test(file)));
});

test('runtime dependency placement matches BB runtime shims and package files expose runtime sources', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const shimmed = ['react', 'react-dom', '@radix-ui/react-dialog', '@radix-ui/react-alert-dialog', '@radix-ui/react-popover',
    '@radix-ui/react-select', '@radix-ui/react-dropdown-menu', '@radix-ui/react-context-menu', '@radix-ui/react-menubar',
    '@radix-ui/react-hover-card', '@radix-ui/react-tooltip', '@radix-ui/react-navigation-menu', 'sonner', 'vaul',
    '@pierre/diffs', 'clsx', 'tailwind-merge', 'class-variance-authority'];
  for (const name of shimmed) assert.equal(pkg.dependencies[name], undefined, name + ' must not be bundled');
  for (const name of ['@radix-ui/react-slot', 'zod', '@get-bb/plugin-sdk'])
    assert.ok(pkg.dependencies[name], name + ' is a non-shimmed runtime dependency');
  for (const name of ['vaul', 'class-variance-authority']) {
    assert.equal(pkg.dependencies[name], undefined);
    assert.equal(pkg.devDependencies[name], undefined);
  }
  for (const entry of ['lib/', 'hooks/', 'components.json']) assert.ok(pkg.files.includes(entry), entry);
});
