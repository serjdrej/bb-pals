import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import { WatchFault } from './automations-adapter.ts';
import type { DryRunDependencies } from './watch-evaluator.ts';

const exec = promisify(execFile);

function envValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform) {
  if (platform !== 'win32') return env[key];
  const actual = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase());
  return actual ? env[actual] : undefined;
}

function validWindowsGh(candidate: string, isFile: (candidate: string) => boolean) {
  try {
    return win32Path.isAbsolute(candidate) && isFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function validPosixGh(candidate: string, prefix?: string) {
  try {
    if (!candidate.startsWith('/')) return null;
    const file = realpathSync.native(candidate);
    if (prefix && file !== candidate && !file.startsWith(prefix + '/Cellar/gh/')) return null;
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) return null;
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

export function installedGh(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  isFile: (candidate: string) => boolean = candidate => statSync(candidate).isFile()) {
  const seen = new Set<string>();
  const attempt = (candidate: string | undefined, posixPrefix?: string) => {
    if (!candidate) return null;
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return null;
    seen.add(key);
    return platform === 'win32' ? validWindowsGh(candidate, isFile) : validPosixGh(candidate, posixPrefix);
  };
  const explicit = attempt(envValue(env, 'GH_PATH', platform));
  if (explicit) return explicit;
  if (platform === 'win32') {
    const fixed = [
      ...['ProgramFiles', 'ProgramFiles(x86)'].map(key => {
        const root = envValue(env, key, platform);
        return root ? win32Path.join(root, 'GitHub CLI', 'gh.exe') : undefined;
      }),
      ...['LOCALAPPDATA', 'USERPROFILE'].map(key => {
        const root = envValue(env, key, platform);
        return root ? key === 'LOCALAPPDATA'
          ? win32Path.join(root, 'Programs', 'GitHub CLI', 'gh.exe')
          : win32Path.join(root, 'scoop', 'shims', 'gh.exe') : undefined;
      }),
    ];
    for (const candidate of fixed) {
      const file = attempt(candidate);
      if (file) return file;
    }
    for (const directory of (envValue(env, 'PATH', platform) ?? '').split(';')) {
      const trimmed = directory.trim().replace(/^"(.*)"$/, '$1');
      if (!trimmed || !win32Path.isAbsolute(trimmed)) continue;
      const file = attempt(win32Path.join(trimmed, 'gh.exe'));
      if (file) return file;
    }
  } else {
    for (const prefix of ['/usr/local', '/opt/homebrew', '/usr']) {
      const file = attempt(prefix + '/bin/gh', prefix);
      if (file) return file;
    }
  }
  throw new WatchFault('GITHUB');
}

export function ghChildEnvironment(platform: NodeJS.Platform = process.platform, source: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = {
    GH_HOST: 'github.com',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  if (platform === 'win32') {
    const path = envValue(source, 'PATH', platform);
    if (path !== undefined) env.PATH = path;
  } else {
    env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  }
  for (const key of [
    'HOME',
    'GH_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    ...(platform === 'win32' ? ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT'] : []),
  ]) {
    const value = envValue(source, key, platform);
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export const runWatchGh: DryRunDependencies['runGh'] = async (args, { signal, timeoutMs }) => {
  const executable = installedGh();
  const pending = exec(executable, args, {
    cwd: process.platform === 'win32' ? tmpdir() : '/',
    encoding: 'utf8',
    shell: false,
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    signal,
    env: ghChildEnvironment(),
  });
  const closed = new Promise<void>(resolve => pending.child.once('close', () => resolve()));
  try {
    const { stdout } = await pending;
    return stdout;
  } catch (error) {
    const childError = error as { killed?: boolean; signal?: string; code?: unknown; exitCode?: unknown };
    if (typeof childError.code === 'number' && childError.exitCode === undefined)
      childError.exitCode = childError.code;
    if (childError.killed && childError.signal === 'SIGKILL')
      throw Object.assign(new Error(), { code: 'ETIMEDOUT' });
    throw error;
  } finally {
    await closed;
  }
};
