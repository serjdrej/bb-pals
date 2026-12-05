import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 as win32Path } from 'node:path';
import { test } from 'node:test';
import * as githubCli from '../github-cli.ts';

const { installedGh, runWatchGh, ghChildEnvironment } = githubCli;

test('Windows gh resolution uses GH_PATH, fixed locations and only absolute PATH entries', () => {
  const explicit = 'C:\\tools\\gh.exe';
  const fixedRoot = 'C:\\fixed';
  const fixed = win32Path.join(fixedRoot, 'GitHub CLI', 'gh.exe');
  const localAppData = win32Path.join('C:\\local', 'Programs', 'GitHub CLI', 'gh.exe');
  const scoop = win32Path.join('C:\\user', 'scoop', 'shims', 'gh.exe');
  const pathDirectory = 'C:\\path';
  const pathGh = win32Path.join(pathDirectory, 'gh.exe');
  const quotedDirectory = 'C:\\quoted path';
  const quotedGh = win32Path.join(quotedDirectory, 'gh.exe');
  const files = new Set([explicit, fixed, localAppData, scoop, pathGh, quotedGh]);
  const isFile = file => files.has(file);

  assert.equal(installedGh('win32', { GH_PATH: explicit, PATH: pathDirectory }, isFile), explicit);
  assert.equal(installedGh('win32', { ProgramFiles: fixedRoot, PATH: pathDirectory }, isFile), fixed);
  assert.equal(installedGh('win32', { LOCALAPPDATA: 'C:\\local' }, isFile), localAppData);
  assert.equal(installedGh('win32', { USERPROFILE: 'C:\\user' }, isFile), scoop);
  assert.equal(installedGh('win32', { PATH: `relative;${pathDirectory}` }, isFile), pathGh);
  assert.equal(installedGh('win32', { PATH: `"${quotedDirectory}"` }, isFile), quotedGh);
  assert.throws(() => installedGh('win32', { GH_PATH: 'relative\\gh.exe', PATH: 'relative' }, () => true), {
    code: 'GITHUB',
  });
});

test('POSIX gh resolution requires an absolute executable and rejects unsafe files', t => {
  if (process.platform === 'win32') {
    // No POSIX fixed locations exist on a Windows host.
    assert.throws(() => installedGh('linux', {}), { code: 'GITHUB' });
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'bb-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, 'gh-real');
  writeFileSync(real, '#!/bin/sh\nexit 0\n');
  chmodSync(real, 0o755);
  const link = join(dir, 'gh-link');
  symlinkSync(real, link);

  // A symlinked GH_PATH resolves to the real executable.
  assert.equal(installedGh('linux', { GH_PATH: link }), realpathSync(real));

  // A group/world-writable candidate is unsafe and must be rejected.
  chmodSync(real, 0o777);
  try {
    const found = installedGh('linux', { GH_PATH: real });
    assert.notEqual(found, realpathSync(real));
  } catch (error) {
    assert.equal(error.code, 'GITHUB');
  }
});

test('gh child environments are minimal and platform-specific', () => {
  assert.equal(typeof ghChildEnvironment, 'function', 'github-cli.ts must export ghChildEnvironment');
  const windows = ghChildEnvironment('win32', {
    PATH: 'C:\\tools', APPDATA: 'C:\\appdata', LOCALAPPDATA: 'C:\\local', USERPROFILE: 'C:\\user',
    SYSTEMROOT: 'C:\\windows', COMSPEC: 'C:\\windows\\cmd.exe', PATHEXT: '.EXE', GH_CONFIG_DIR: 'C:\\gh',
    GITHUB_TOKEN: 'token', HTTPS_PROXY: 'https-proxy', HTTP_PROXY: 'http-proxy', NO_PROXY: 'no-proxy',
    ALL_PROXY: 'all-proxy', HOME: 'home-value', RANDOM: 'leak',
  });
  for (const key of ['GH_HOST', 'GH_PROMPT_DISABLED', 'GH_NO_UPDATE_NOTIFIER', 'GH_NO_EXTENSION_UPDATE_NOTIFIER',
    'GIT_TERMINAL_PROMPT'])
    assert.ok(Object.hasOwn(windows, key), key);
  assert.equal(windows.PATH, 'C:\\tools');
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'GH_CONFIG_DIR',
    'GITHUB_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY'])
    assert.ok(Object.hasOwn(windows, key), key);
  assert.equal(windows.HOME, 'home-value');
  assert.equal(Object.hasOwn(windows, 'RANDOM'), false);

  const posix = ghChildEnvironment('linux', { PATH: '/custom', HOME: '/home/example', ALL_PROXY: 'all-proxy' });
  assert.equal(posix.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(posix.HOME, '/home/example');
  assert.equal(posix.ALL_PROXY, 'all-proxy');
  assert.equal(Object.hasOwn(posix, 'APPDATA'), false);
});

test('a failing gh child preserves stderr and exitCode', async () => {
  const previous = process.env.GH_PATH;
  process.env.GH_PATH = process.execPath;
  try {
    await assert.rejects(
      runWatchGh(['api', 'definitely/not-a-node-entrypoint'], { signal: new AbortController().signal, timeoutMs: 5000 }),
      error => error.exitCode === 1 && typeof error.stderr === 'string' && error.stderr.length > 0,
    );
  } finally {
    if (previous === undefined) delete process.env.GH_PATH;
    else process.env.GH_PATH = previous;
  }
});
