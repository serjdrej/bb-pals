import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { evaluateDryRun, parseWatchConfig, type DryRunDependencies } from './automation/bb-watch.mjs';
import { WatchFault, type Automation } from './automations-adapter.ts';
import type { DryRunState, WatchConfig } from './rpc.ts';

export const legacySha = '70af879f91d25bb88fd9a5d97c54b1ce2003d1bc0053636fb2090024ab041c08';
export const currentSha = 'b1e8668582fc38e59899a2e31a02d19194e0d2fc18060273526f06c8c1764585';
const pilot = {
  host: 'host_hjkarb6d7g',
  project: 'proj_nuwmz6hgd4',
  automation: 'auto_3izl3lqt7t4',
  thread: 'thr_7bedxqe6rb',
  directory: '/Users/dboxee/projects/bb/BB-настройка',
};
const configName = 'bb-watch-config.json';
const snapshotName = 'bb-watch-memory.json';
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type Installation = 'legacy' | 'current';

export function pilotVersion(a: Automation): Installation | null {
  if (
    a.projectId !== pilot.project ||
    a.id !== pilot.automation ||
    a.execution.mode !== 'script' ||
    a.execution.interpreter !== 'node'
  )
    return null;
  const sha = hash(a.execution.script ?? '');
  return sha === currentSha ? 'current' : sha === legacySha ? 'legacy' : null;
}

export function inspectInstallation(a: Automation, threadId: string | undefined, hostId: string | null) {
  const e = a.execution;
  let version: Installation | null = null;
  let reason: string | null = null;
  if (
    a.projectId !== pilot.project ||
    a.id !== pilot.automation ||
    e.mode !== 'script' ||
    e.interpreter !== 'node'
  )
    reason = 'Специальные функции доступны для сценария Node установленного пилота bb Watch.';
  else if (threadId !== pilot.thread || e.env?.BB_WATCH_THREAD_ID !== pilot.thread)
    reason = 'Получатель отличается от треда пилота.';
  else if (hostId !== pilot.host) reason = 'Хост сервера отличается от хоста пилота.';
  else if (e.env.BB_WATCH_MEMORY_PATH !== pilot.directory + '/' + snapshotName)
    reason = 'Сценарий использует другой путь снимка.';
  else {
    version = pilotVersion(a);
    if (version === 'legacy') {
      reason = 'Установленный сценарий использует встроенные цели. Чтобы редактировать список, обновите сохранённую копию сценария в Automations до версии 0.5.0.';
    } else if (!version) reason = 'Хеш установленного сценария отличается от поддерживаемых версий.';
  }
  return { version, reason };
}

function trustedDirectory(directory: string) {
  const canonical = realpathSync.native(directory);
  if (canonical !== resolve(directory)) throw new WatchFault('FORBIDDEN');
  if (process.getuid) {
    const uid = process.getuid();
    for (let path = canonical; ; path = dirname(path)) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022) !== 0)
        throw new WatchFault('FORBIDDEN');
      if (dirname(path) === path) break;
    }
  }
  return canonical;
}

function readOptional(directory: string, name: string, limit: number) {
  const path = join(trustedDirectory(directory), name);
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw new WatchFault('FORBIDDEN');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid file');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length !== stat.size) throw new Error('File changed');
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

const exec = promisify(execFile);
function installedGh() {
  for (const prefix of ['/usr/local', '/opt/homebrew', '/usr']) {
    const candidate = prefix + '/bin/gh';
    try {
      const file = realpathSync.native(candidate);
      if (file !== candidate && !file.startsWith(prefix + '/Cellar/gh/')) continue;
      const stat = lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Try the next fixed installation prefix.
    }
  }
  throw new WatchFault('GITHUB');
}

const runGh: DryRunDependencies['runGh'] = async (args, { signal, timeoutMs }) => {
  const executable = installedGh();
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    GH_HOST: 'github.com',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of [
    'HOME',
    'GH_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'HTTPS_PROXY',
    'NO_PROXY',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const pending = exec(executable, args, {
    cwd: '/',
    encoding: 'utf8',
    shell: false,
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    signal,
    env,
  });
  const closed = new Promise<void>(resolve => pending.child.once('close', () => resolve()));
  try {
    const { stdout } = await pending;
    return stdout;
  } catch (error) {
    const childError = error as { killed?: boolean; signal?: string };
    if (childError.killed && childError.signal === 'SIGKILL')
      throw Object.assign(new Error(), { code: 'ETIMEDOUT' });
    throw error;
  } finally {
    await closed;
  }
};

const writers = new Set<string>();
type Job = {
  jobId: string;
  profile: string;
  revision: number;
  requestId: string;
  pair: string;
  state: DryRunState;
  expires: number;
  controller: AbortController;
  finished?: Promise<void>;
  eviction?: NodeJS.Timeout;
};

// Dependencies are fixed by the server at startup. Tests use an isolated directory and runner.
export function watchService(directory = pilot.directory, github = runGh, deadlineMs = 110000) {
  const jobs = new Map<string, Job>();
  function readConfig(version: Installation) {
    return version === 'legacy' ? null : readOptional(directory, configName, 32 * 1024);
  }
  function configGet(version: Installation) {
    try {
      const bytes = readConfig(version);
      return {
        config: parseWatchConfig(bytes),
        etag: bytes ? hash(bytes) : 'default',
        source: bytes ? ('file' as const) : ('default' as const),
        editable: version === 'current',
      };
    } catch (error) {
      if (error instanceof WatchFault) throw error;
      throw new WatchFault('INVALID_CONFIG');
    }
  }
  function configSave(version: Installation, config: WatchConfig, expectedEtag: string) {
    if (version !== 'current') throw new WatchFault('UNSUPPORTED');
    const path = join(trustedDirectory(directory), configName);
    if (writers.has(path)) throw new WatchFault('BUSY');
    writers.add(path);
    const staged = path + '.' + randomUUID() + '.tmp';
    let created = false;
    try {
      const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n');
      let validated;
      try {
        validated = parseWatchConfig(bytes);
      } catch {
        throw new WatchFault('INVALID_CONFIG');
      }
      if (configGet(version).etag !== expectedEtag) throw new WatchFault('CONFLICT');
      const fd = openSync(staged, 'wx', 0o600);
      created = true;
      try {
        writeFileSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
      renameSync(staged, path);
      created = false;
      return { config: validated, etag: hash(bytes) };
    } finally {
      writers.delete(path);
      if (created) unlinkSync(staged);
    }
  }
  function start(profile: string, revision: number, pair: string, requestId: string, version: Installation) {
    let active = 0;
    for (const job of jobs.values()) {
      if (job.expires <= Date.now()) {
        jobs.delete(job.jobId);
        continue;
      }
      if (job.profile === profile && job.revision === revision && job.requestId === requestId)
        return { jobId: job.jobId };
      if (job.state.state === 'running') {
        if (job.pair === pair) throw new WatchFault('BUSY');
        active++;
      }
    }
    if (active >= 2) throw new WatchFault('BUSY');
    const controller = new AbortController();
    const job: Job = {
      jobId: randomUUID(),
      profile,
      revision,
      requestId,
      pair,
      state: { state: 'running' },
      expires: Infinity,
      controller,
    };
    jobs.set(job.jobId, job);
    const timeoutMs = Math.min(deadlineMs, 110000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    job.finished = evaluateDryRun(
      {
        readConfig: () => readConfig(version),
        readSnapshot: () => readOptional(directory, snapshotName, 4 * 1024 * 1024),
        runGh: github,
      },
      { signal: controller.signal, timeoutMs },
    )
      .then(report => {
        job.state = report.ok
          ? { state: 'done', report }
          : { state: 'failed', code: report.code, message: report.message };
      })
      .catch(() => {
        job.state = { state: 'failed', code: 'INTERNAL', message: 'Не удалось завершить тест.' };
      })
      .finally(() => {
        clearTimeout(timer);
        job.expires = Date.now() + 300000;
        job.eviction = setTimeout(() => jobs.delete(job.jobId), 300000).unref();
      });
    return { jobId: job.jobId };
  }
  return {
    start,
    configGet,
    configSave,
    result(profile: string, revision: number, jobId: string) {
      const job = jobs.get(jobId);
      if (!job || job.profile !== profile || job.revision !== revision || job.expires <= Date.now())
        throw new WatchFault('EXPIRED');
      return job.state;
    },
    async dispose() {
      const pending = [...jobs.values()];
      for (const job of pending) job.controller.abort();
      await Promise.allSettled(pending.map(job => job.finished));
      for (const job of pending) clearTimeout(job.eviction);
      jobs.clear();
    },
  };
}
