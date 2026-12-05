import type { Locale } from './i18n.ts';
import { serverText } from './server-i18n.ts';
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
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import {
  evaluateDryRun, parseWatchConfig, parseWatchStaging, watchStagingLimit, watchStagingSuffix,
  type DryRunDependencies, type WatchBatch, type WatchEvent,
} from './watch-evaluator.ts';
import type { Database } from './assistant-storage.ts';
import { WatchFault, type Automation } from './automations-adapter.ts';
import { writeInboxItem, type OnInboxWrite } from './inbox-service.ts';
import { sourceRef, type DryRunState, type WatchConfig, type WatchTarget } from './rpc.ts';

export const legacySha = '70af879f91d25bb88fd9a5d97c54b1ce2003d1bc0053636fb2090024ab041c08';
export const configSha = 'b1e8668582fc38e59899a2e31a02d19194e0d2fc18060273526f06c8c1764585';
export const currentSha = 'eadb28f8d0a052d025b416219fe64290150ba266bc2accf1a2e2636108ef4b9d';
type WatchPilot = Readonly<WatchTarget & { host: string; thread: string; directory: string }>;
const configName = 'bb-watch-config.json';
const snapshotName = 'bb-watch-memory.json';
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const installations = new Map([
  [legacySha, { configWrite: false, inboxDelivery: false }],
  [configSha, { configWrite: true, inboxDelivery: false }],
  [currentSha, { configWrite: true, inboxDelivery: true }],
]);
type Installation = { configWrite: boolean; inboxDelivery: boolean };
export const inboxUpgradeReason = 'Доставка во Входящие доступна после обновления сценария';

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

function readOptional(directory: string, name: string, limit: number, staging = false) {
  const path = join(trustedDirectory(directory), name);
  let original;
  let fd;
  try {
    original = lstatSync(path);
    if (!original.isFile()) throw new WatchFault('FORBIDDEN');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (staging && (
      stat.dev !== original.dev || stat.ino !== original.ino || stat.nlink !== 1
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
    ))) throw new WatchFault('FORBIDDEN');
    if (stat.size > limit) {
      if (staging) throw new WatchFault('INVALID_SNAPSHOT');
      throw new Error('Invalid file');
    }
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

const titles = {
  release: 'Вышел релиз',
  tag: 'Вышел тег',
  branch_commits: 'Новые коммиты',
  pr_opened: 'Открыт PR',
  merged: 'PR принят',
  closed: 'PR закрыт без слияния',
  changes_requested: 'Запрошены правки',
  ci_failed: 'Ошибка CI',
};

function clipped(value: string, limit: number) {
  if (value.length <= limit) return value;
  return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function watchInboxEvent(event: WatchEvent, transitionId: string, locale: Locale = 'en') {
  const { kind, object } = event;
  const { repo, url } = object;
  const ref = sourceRef.safeParse({ kind: 'github', repo, url });
  if (!ref.success) throw new WatchFault('INVALID_SNAPSHOT', 'Некорректная ссылка события bb Watch.');
  const identity: unknown[] = [repo.toLowerCase(), 'number' in object ? object.number : null, kind];
  let evidence;
  switch (event.kind) {
    case 'release':
    case 'tag':
      identity.push(event.evidence.tag);
      evidence = serverText(locale, 'Тег {tag}', { tag: event.evidence.tag });
      break;
    case 'branch_commits':
      identity.push(event.object.branch, event.evidence.to);
      evidence = serverText(locale, 'Ветка {branch}: {count}. {subjects}', {
        branch: event.object.branch, count: event.evidence.count, subjects: event.evidence.subjects.join('; '),
      });
      break;
    case 'pr_opened':
      identity.push(event.evidence.head.toLowerCase());
      evidence = serverText(locale, 'Head {head}', { head: event.evidence.head.toLowerCase() });
      break;
    case 'ci_failed': {
      const head = event.evidence.head.toLowerCase();
      identity.push(head);
      evidence = serverText(locale, 'Head {head}\nУпавшие проверки: {checks}', { head, checks: [...event.evidence.failures].sort().join(', ') });
      break;
    }
    case 'changes_requested': {
      const ids = [...event.evidence.reviewIds].sort();
      identity.push(ids.length ? ids : transitionId);
      evidence = ids.length ? serverText(locale, 'Новые ревью: {ids}', { ids: ids.join(', ') }) : serverText(locale, 'Решение ревью изменилось на CHANGES_REQUESTED.');
      break;
    }
    default:
      identity.push(transitionId);
      evidence = serverText(locale, 'Состояние PR: {from} → {to}', event.evidence);
  }
  const target = 'number' in object ? `${repo}#${object.number}` : kind === 'branch_commits' ? `${repo}@${object.branch}` : repo;
  return {
    key: hash(JSON.stringify(identity)), title: clipped(`${serverText(locale, titles[kind])} · ${target}`, 120),
    evidence: clipped(evidence, 2000), sourceRef: ref.data, source: 'watch' as const, kind: 'event' as const,
  };
}

// Called inside the binding check's SQLite transaction.
export function acceptWatchBatch(db: Database, assistantId: string, batch: WatchBatch, onWrite?: OnInboxWrite, locale: Locale = 'en') {
  const { batchId } = batch;
  const payloadHash = hash(JSON.stringify(batch));
  const receipt = db.prepare('SELECT payload_hash, assistant_id, created_at FROM assistant_watch_receipts WHERE batch_id=?')
    .get(batchId) as { payload_hash: string; assistant_id: string; created_at: number } | undefined;
  if (receipt && (receipt.payload_hash !== payloadHash || receipt.assistant_id !== assistantId))
    throw new WatchFault('CONFLICT');
  const createdAt = receipt?.created_at ?? Date.now();
  if (!receipt) {
    for (const event of batch.events) writeInboxItem(db, { assistantId, ...watchInboxEvent(event, batchId, locale) }, createdAt, onWrite);
    db.prepare('INSERT INTO assistant_watch_receipts (batch_id,payload_hash,assistant_id,created_at) VALUES (?,?,?,?)')
      .run(batchId, payloadHash, assistantId, createdAt);
  }
  return { ok: true as const, batchId, payloadHash, createdAt };
}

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
export function watchService(location: WatchPilot | string | null = null, github = runWatchGh, deadlineMs = 110000, fingerprint = hash) {
  const pilot = typeof location === 'string' ? null : location;
  const directory = typeof location === 'string' ? location : pilot?.directory;
  const jobs = new Map<string, Job>();
  function requireDirectory() {
    if (!directory) throw new WatchFault('UNSUPPORTED');
    return directory;
  }
  function matchesPilot(pilot: WatchPilot, a: Automation): a is Automation & { execution: Extract<Automation['execution'], { mode: 'script' }> } {
    return a.projectId === pilot.projectId && a.id === pilot.automationId &&
      a.execution.mode === 'script' && a.execution.interpreter === 'node';
  }
  function pilotVersion(a: Automation): Installation | null {
    if (!pilot || !matchesPilot(pilot, a)) return null;
    return installations.get(fingerprint(a.execution.script ?? '')) ?? null;
  }
  function inspectInstallation(a: Automation, threadId: string | undefined, hostId: string | null, locale: Locale = 'en') {
    let version: Installation | null = null;
    let reason: string | null = null;
    if (!pilot) reason = 'Пилот bb Watch не настроен.';
    else if (!matchesPilot(pilot, a))
      reason = 'Специальные функции доступны для сценария Node установленного пилота bb Watch.';
    else if (threadId !== pilot.thread || a.execution.env?.BB_WATCH_THREAD_ID !== pilot.thread)
      reason = 'Получатель отличается от треда пилота.';
    else if (hostId !== pilot.host) reason = 'Хост сервера отличается от хоста пилота.';
    else if (a.execution.env?.BB_WATCH_MEMORY_PATH !== join(pilot.directory, snapshotName))
      reason = 'Сценарий использует другой путь снимка.';
    else {
      version = pilotVersion(a);
      if (version && !version.configWrite) {
        reason = 'Установленный сценарий использует встроенные цели. Чтобы редактировать список, обновите сохранённую копию сценария в Automations.';
      } else if (!version) reason = 'Хеш установленного сценария отличается от поддерживаемых версий.';
    }
    return { version, reason: reason === null ? null : serverText(locale, reason) };
  }
  function readConfig(version: Installation) {
    return version.configWrite ? readOptional(requireDirectory(), configName, 32 * 1024) : null;
  }
  function configGet(version: Installation) {
    try {
      const bytes = readConfig(version);
      return {
        config: parseWatchConfig(bytes),
        etag: bytes ? hash(bytes) : 'default',
        source: bytes ? ('file' as const) : ('default' as const),
        editable: version.configWrite,
      };
    } catch (error) {
      if (error instanceof WatchFault) throw error;
      throw new WatchFault('INVALID_CONFIG');
    }
  }
  function configSave(version: Installation, config: WatchConfig, expectedEtag: string) {
    if (!version.configWrite) throw new WatchFault('UNSUPPORTED');
    if (config.version !== 1) throw new WatchFault('INVALID_CONFIG', 'Пилотный bb Watch поддерживает только цели releases и pulls.');
    const path = join(trustedDirectory(requireDirectory()), configName);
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
  function start(profile: string, revision: number, pair: string, requestId: string, version: Installation, locale: Locale = 'en') {
    const directory = requireDirectory();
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
      { signal: controller.signal, timeoutMs, locale },
    )
      .then(report => {
        job.state = report.ok
          ? { state: 'done', report }
          : { state: 'failed', code: report.code, message: report.message };
      })
      .catch(() => {
        job.state = { state: 'failed', code: 'INTERNAL', message: serverText(locale, 'Не удалось завершить тест.') };
      })
      .finally(() => {
        clearTimeout(timer);
        job.expires = Date.now() + 300000;
        job.eviction = setTimeout(() => jobs.delete(job.jobId), 300000).unref();
      });
    return { jobId: job.jobId };
  }
  return {
    pilotTarget: pilot && { projectId: pilot.projectId, automationId: pilot.automationId },
    pilotVersion,
    inspectInstallation,
    start,
    configGet,
    configSave,
    readInboxBatch() {
      let bytes: Buffer | null;
      try {
        bytes = readOptional(requireDirectory(), snapshotName + watchStagingSuffix, watchStagingLimit, true);
      } catch (error) {
        if (error instanceof WatchFault) throw error;
        throw new WatchFault('FORBIDDEN');
      }
      if (!bytes) throw new WatchFault('NOT_FOUND', 'Нет сохранённой партии bb Watch.');
      try {
        return parseWatchStaging(bytes).batch;
      } catch {
        throw new WatchFault('INVALID_SNAPSHOT', 'Некорректная партия bb Watch.');
      }
    },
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
