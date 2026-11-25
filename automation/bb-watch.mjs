import { execFile, execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const legacyRepo = 'get-bb/bb';
const defaultConfig = {
  version: 1,
  releases: [legacyRepo],
  pulls: [
    { repo: legacyRepo, number: 8037 },
    { repo: 'kalindudc/burn', number: 24 },
    { repo: 'kalindudc/burn', number: 26 },
  ],
};
const configLimit = 32 * 1024;
const snapshotLimit = 4 * 1024 * 1024;
export const watchStagingLimit = 256 * 1024;
export const watchStagingSuffix = '.staging.json';
const deadlineMs = 90_000;
const processLimit = { encoding: 'utf8', timeout: 25_000, maxBuffer: 4 * 1024 * 1024, shell: false };
const concurrency = 4;
const execFileAsync = promisify(execFile);
const prFields = 'state,reviewDecision,reviews,statusCheckRollup,url,headRefOid';
const releaseFields = '{tag: .tag_name, url: .html_url}';
const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const pullStates = new Set(['OPEN', 'MERGED', 'CLOSED']);
const repoPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9._][a-z0-9._-]*(?![\s\S])/i;
const messages = {
  INVALID_CONFIG: 'Не удалось прочитать корректный конфиг bb Watch.',
  INVALID_SNAPSHOT: 'Не удалось прочитать корректный снимок bb Watch.',
  GITHUB: 'Не удалось получить данные из GitHub через gh.',
  TIMEOUT: 'Истекло время ожидания данных GitHub.',
  INTERNAL: 'Не удалось выполнить проверку bb Watch.',
};
const reportHeader = { version: 1, mode: 'dry-run' };

class WatchError extends Error {
  constructor(code, message = messages[code]) {
    super(message);
    this.code = code;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isRepo(value) {
  if (typeof value !== 'string' || !repoPattern.test(value)) return false;
  const [owner, repo] = value.split('/');
  return owner.length <= 39 && repo.length <= 100 && repo !== '.' && repo !== '..';
}

function isPullNumber(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function pullRef({ repo, number }) {
  return `${repo}#${number}`;
}

function parsePullRef(ref) {
  const [repo, digits] = ref.split('#');
  const number = Number(digits);
  return isRepo(repo) && isPullNumber(number) && pullRef({ repo, number }) === ref ? { repo, number } : null;
}

function isRepoUrl(value, repo) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value)) return false;
  try {
    const url = new URL(value);
    const [, owner, name] = url.pathname.split('/');
    return url.hostname === 'github.com' && !url.port && !url.username && !url.password
      && `${owner}/${name}`.toLowerCase() === repo.toLowerCase();
  } catch {
    return false;
  }
}

function isTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

function isRelease(value, repo) {
  return isObject(value) && typeof value.tag === 'string' && value.tag.length > 0 && isRepoUrl(value.url, repo);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function isPullSnapshot(value, repo) {
  return isObject(value) && pullStates.has(value.state) && isRepoUrl(value.url, repo)
    && typeof value.head === 'string' && value.head.length > 0 && typeof value.reviewDecision === 'string'
    && isStringArray(value.changesRequested) && isStringArray(value.failures);
}

function isUnique(values) {
  return new Set(values.map(value => value.toLowerCase())).size === values.length;
}

function parseJson(contents, limit, code) {
  try {
    const bytes = typeof contents === 'string' ? Buffer.from(contents) : contents;
    if (bytes.byteLength > limit) throw new WatchError(code);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new WatchError(code);
  }
}

/** Parse a sidecar verbatim, or select the built-in targets when it is absent. */
export function parseWatchConfig(contents) {
  if (contents === null) return structuredClone(defaultConfig);
  const config = parseJson(contents, configLimit, 'INVALID_CONFIG');
  if (!hasKeys(config, ['version', 'releases', 'pulls']) || config.version !== 1
      || !Array.isArray(config.releases) || config.releases.length > 10
      || !Array.isArray(config.pulls) || config.pulls.length > 30
      || config.releases.length + config.pulls.length === 0
      || !config.releases.every(isRepo) || !isUnique(config.releases)
      || !config.pulls.every(pull => hasKeys(pull, ['repo', 'number']) && isRepo(pull.repo) && isPullNumber(pull.number))
      || !isUnique(config.pulls.map(pullRef))) {
    throw new WatchError('INVALID_CONFIG');
  }
  return config;
}

function parseSnapshot(contents) {
  if (contents === null) return null;
  const snapshot = parseJson(contents, snapshotLimit, 'INVALID_SNAPSHOT');
  if (!isObject(snapshot) || snapshot.schemaVersion !== 1 || !isTimestamp(snapshot.checkedAt)
      || (snapshot.lastAlertAt !== null && !isTimestamp(snapshot.lastAlertAt))
      || !isObject(snapshot.pulls) || (!Object.hasOwn(snapshot, 'release') && !Object.hasOwn(snapshot, 'releases'))
      || (Object.hasOwn(snapshot, 'release') && !isRelease(snapshot.release, legacyRepo))) {
    throw new WatchError('INVALID_SNAPSHOT');
  }
  if (Object.hasOwn(snapshot, 'releases')) {
    if (!isObject(snapshot.releases) || !isUnique(Object.keys(snapshot.releases))
        || !Object.entries(snapshot.releases).every(([repo, release]) => isRepo(repo) && isRelease(release, repo))) {
      throw new WatchError('INVALID_SNAPSHOT');
    }
  }
  if (!isUnique(Object.keys(snapshot.pulls)) || !Object.entries(snapshot.pulls).every(([ref, pull]) => {
    const target = parsePullRef(ref);
    return target && isPullSnapshot(pull, target.repo);
  })) {
    throw new WatchError('INVALID_SNAPSHOT');
  }
  return snapshot;
}

function releaseEntries(snapshot) {
  if (Object.hasOwn(snapshot, 'releases')) return Object.entries(snapshot.releases);
  return snapshot.release ? [[legacyRepo, snapshot.release]] : [];
}

function byLowercaseKey(entries) {
  return new Map(entries.map(([key, value]) => [key.toLowerCase(), value]));
}

function compareSnapshots(previous, current) {
  if (!previous) return [];
  const alerts = [];
  const oldReleases = byLowercaseKey(releaseEntries(previous));
  for (const [repo, { tag, url }] of releaseEntries(current)) {
    const old = oldReleases.get(repo.toLowerCase());
    if (old && tag !== old.tag) {
      alerts.push({ kind: 'release', object: { repo, url }, evidence: { tag } });
    }
  }
  const oldPulls = byLowercaseKey(Object.entries(previous.pulls));
  for (const [ref, pr] of Object.entries(current.pulls)) {
    const old = oldPulls.get(ref.toLowerCase());
    if (!old) continue;
    const { repo, number } = parsePullRef(ref);
    const object = { repo, number, url: pr.url };
    if (old.state !== pr.state && pr.state === 'MERGED') {
      alerts.push({ kind: 'merged', object, evidence: { from: old.state, to: pr.state } });
    }
    if (old.state !== pr.state && pr.state === 'CLOSED') {
      alerts.push({ kind: 'closed', object, evidence: { from: old.state, to: pr.state } });
    }
    if (pr.state !== 'OPEN') continue;
    const reviewIds = [...new Set(pr.changesRequested.filter(id => !old.changesRequested.includes(id)))].sort();
    if (reviewIds.length || (pr.reviewDecision === 'CHANGES_REQUESTED' && old.reviewDecision !== pr.reviewDecision)) {
      alerts.push({ kind: 'changes_requested', object, evidence: { reviewIds } });
    }
    if (pr.failures.length && (old.head !== pr.head || pr.failures.some(name => !old.failures.includes(name)))) {
      alerts.push({ kind: 'ci_failed', object, evidence: { head: pr.head, failures: pr.failures } });
    }
  }
  return alerts;
}

function alertMessage({ kind, object, evidence }) {
  const { repo, url } = object;
  const link = `[${pullRef(object)}](${url})`;
  switch (kind) {
    case 'release': {
      const label = repo.toLowerCase() === legacyRepo ? 'bb' : repo;
      return `Вышел [${label} ${evidence.tag}](${url}). Посмотреть изменения и решить, когда обновить сервер.`;
    }
    case 'merged': return `${link} принят. Для локального форка проверьте, когда изменение попадёт в релиз.`;
    case 'closed': return `${link} закрыт без слияния. Проверьте причину закрытия.`;
    case 'changes_requested': return `${link} получил запрос на правки. Откройте замечания ревью.`;
    case 'ci_failed': return `В ${link} упала проверка CI. Откройте вкладку Checks.`;
  }
}

const asAlert = event => ({ kind: event.kind, ...event.object, text: alertMessage(event) });

export function evaluateAlerts(previous, current) {
  return compareSnapshots(previous, current).map(asAlert);
}

export function findAlerts(previous, current) {
  return evaluateAlerts(previous, current).map(alert => alert.text);
}

function decodePull(pr, repo) {
  if (!isObject(pr) || !Array.isArray(pr.reviews) || !Array.isArray(pr.statusCheckRollup)
      || !pr.reviews.every(review => isObject(review) && typeof review.state === 'string'
        && (review.state !== 'CHANGES_REQUESTED' || typeof review.id === 'string'))
      || !pr.statusCheckRollup.every(check =>
        isObject(check) && typeof (check.conclusion ?? check.state ?? check.status) === 'string')) {
    throw new WatchError('GITHUB');
  }
  const pull = {
    state: pr.state,
    url: pr.url,
    head: pr.headRefOid,
    reviewDecision: pr.reviewDecision,
    changesRequested: pr.reviews.filter(review => review.state === 'CHANGES_REQUESTED').map(review => review.id),
    failures: [...new Set(pr.statusCheckRollup
      .filter(check => failedChecks.has(check.conclusion ?? check.state))
      .map(check => check.name ?? check.context ?? 'CI'))].sort(),
  };
  if (!isPullSnapshot(pull, repo)) throw new WatchError('GITHUB');
  return pull;
}

function isDefaultConfig(config) {
  const releases = new Set(config.releases.map(repo => repo.toLowerCase()));
  const pulls = new Set(config.pulls.map(pull => pullRef(pull).toLowerCase()));
  return releases.size === 1 && releases.has(legacyRepo) && pulls.size === defaultConfig.pulls.length
    && defaultConfig.pulls.every(pull => pulls.has(pullRef(pull)));
}

async function collect(config, runGh, { signal, timeoutMs = deadlineMs }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const failed = new AbortController();
  const collectionSignal = AbortSignal.any(signal ? [deadline, failed.signal, signal] : [deadline, failed.signal]);
  const jobs = [
    ...config.releases.map(repo => async () => {
      const release = await github(['api', `repos/${repo}/releases/latest`, '--jq', releaseFields]);
      if (!isRelease(release, repo)) throw new WatchError('GITHUB');
      return { tag: release.tag, url: release.url };
    }),
    ...config.pulls.map(({ repo, number }) => async () =>
      decodePull(await github(['pr', 'view', String(number), '--repo', repo, '--json', prFields]), repo)),
  ];

  async function github(args) {
    collectionSignal.throwIfAborted();
    try {
      const output = await runGh(args, { signal: collectionSignal, timeoutMs: Math.min(timeoutMs, processLimit.timeout) });
      collectionSignal.throwIfAborted();
      return parseJson(output, processLimit.maxBuffer, 'GITHUB');
    } catch (error) {
      const timedOut = deadline.aborted || signal?.aborted || error?.code === 'ETIMEDOUT'
        || (error instanceof WatchError && error.code === 'TIMEOUT');
      throw new WatchError(timedOut ? 'TIMEOUT' : 'GITHUB');
    }
  }

  const results = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (!collectionSignal.aborted && next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  });

  try {
    await Promise.all(workers);
    if (collectionSignal.aborted) throw new WatchError('TIMEOUT');
  } catch (error) {
    failed.abort();
    await Promise.allSettled(workers);
    throw error;
  }

  return {
    releases: Object.fromEntries(config.releases.map((repo, index) => [repo, results[index]])),
    pulls: Object.fromEntries(config.pulls.map((pull, index) => [pullRef(pull), results[config.releases.length + index]])),
  };
}

async function readInput(read, code) {
  try {
    return await read();
  } catch {
    throw new WatchError(code);
  }
}

async function evaluate({ readConfig, readSnapshot, runGh }, options) {
  if (options.signal?.aborted) throw new WatchError('TIMEOUT');
  const config = parseWatchConfig(await readInput(readConfig, 'INVALID_CONFIG'));
  const previous = parseSnapshot(await readInput(readSnapshot, 'INVALID_SNAPSHOT'));
  const legacyFormat = isDefaultConfig(config);
  const { releases, pulls } = await collect(legacyFormat ? defaultConfig : config, runGh, options);
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const release = byLowercaseKey(Object.entries(releases)).get(legacyRepo) ?? previous?.release;
  const current = {
    schemaVersion: 1,
    checkedAt,
    ...(release ? { release } : {}),
    ...(legacyFormat ? {} : { releases }),
    pulls,
  };
  const events = compareSnapshots(previous, current);
  return { previous, current, events, targets: { releases: config.releases.length, pulls: config.pulls.length } };
}

/** Compute a report using only injected reads and an abortable GitHub runner. */
export async function evaluateDryRun(dependencies, options = {}) {
  try {
    const { previous, current, events, targets } = await evaluate(dependencies, options);
    return {
      ...reportHeader, ok: true, checkedAt: current.checkedAt, baseline: previous ? 'existing' : 'missing',
      previousCheckedAt: previous?.checkedAt ?? null, targets, alerts: events.map(asAlert), wouldNotify: events.length > 0,
    };
  } catch (error) {
    return failureReport(error);
  }
}

function safeError(error) {
  return error instanceof WatchError ? error : new WatchError('INTERNAL');
}

function failureReport(error) {
  const { code, message } = safeError(error);
  return { ...reportHeader, ok: false, code, message };
}

function readOptional(path, limit, staging = false) {
  let original;
  try {
    original = lstatSync(path);
    if (!original.isFile()) throw new Error();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit || (staging && (
      stat.dev !== original.dev || stat.ino !== original.ino || stat.nlink !== 1
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
    ))) throw new Error();
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > limit) throw new Error();
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function githubEnv() {
  const env = {};
  for (const key of [
    'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR',
    'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
    'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0',
  };
}

async function runGh(args, { signal, timeoutMs }) {
  try {
    const { stdout } = await execFileAsync('gh', args, {
      ...processLimit, timeout: timeoutMs, signal, killSignal: 'SIGKILL', env: githubEnv(), windowsHide: true,
    });
    return stdout;
  } catch (error) {
    if (error.killed && error.signal === 'SIGKILL' && !signal.aborted) {
      throw new WatchError('TIMEOUT');
    }
    throw new WatchError('GITHUB');
  }
}

function boundedString(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0 && !/\p{Cc}/u.test(value);
}

function identifier(value, prefix) {
  return boundedString(value, 128) && value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(value.slice(prefix.length));
}

function validEvent({ kind, object, evidence }) {
  if (!hasKeys(object, kind === 'release' ? ['repo', 'url'] : ['repo', 'number', 'url'])
    || !isRepo(object.repo) || !boundedString(object.url, 2048) || !isRepoUrl(object.url, object.repo)) return false;
  const url = new URL(object.url);
  if (url.search || url.hash) return false;
  const target = url.pathname.split('/').slice(3).join('/');
  if (kind === 'release') {
    return hasKeys(evidence, ['tag']) && boundedString(evidence.tag, 256)
      && target.startsWith('releases/tag/') && decodeURIComponent(target.slice('releases/tag/'.length)) === evidence.tag;
  }
  if (!isPullNumber(object.number) || target !== `pull/${object.number}`) return false;
  const strings = (items, max) => Array.isArray(items) && items.length <= 256
    && items.every(value => boundedString(value, max)) && new Set(items).size === items.length;
  switch (kind) {
    case 'ci_failed':
      return hasKeys(evidence, ['head', 'failures']) && typeof evidence.head === 'string'
        && /^[a-f0-9]{40}$/i.test(evidence.head) && strings(evidence.failures, 256) && evidence.failures.length > 0;
    case 'changes_requested':
      return hasKeys(evidence, ['reviewIds']) && strings(evidence.reviewIds, 128);
    case 'merged':
    case 'closed':
      return hasKeys(evidence, ['from', 'to']) && evidence.to === kind.toUpperCase()
        && pullStates.has(evidence.from) && evidence.from !== evidence.to;
    default: return false;
  }
}

function validBatch(batch) {
  return hasKeys(batch, ['version', 'batchId', 'projectId', 'automationId', 'recipientThreadId', 'checkedAt', 'events'])
    && batch.version === 1 && typeof batch.batchId === 'string'
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(batch.batchId)
    && identifier(batch.projectId, 'proj_') && identifier(batch.automationId, 'auto_')
    && identifier(batch.recipientThreadId, 'thr_') && isTimestamp(batch.checkedAt)
    && Array.isArray(batch.events) && batch.events.length > 0 && batch.events.length <= 100
    && batch.events.every(event => hasKeys(event, ['kind', 'object', 'evidence']) && validEvent(event))
    && new Set(batch.events.map(event => JSON.stringify([event.object.repo.toLowerCase(), event.object.number, event.kind])))
      .size === batch.events.length;
}

/** Shared by the runner and the Inbox CLI, which reads the same fixed file. */
export function parseWatchStaging(contents) {
  try {
    const value = parseJson(contents, watchStagingLimit, 'INVALID_SNAPSHOT');
    if (hasKeys(value, ['batch', 'phase', 'snapshot']) && validBatch(value.batch)
      && ['pending', 'acknowledged', 'notified'].includes(value.phase)
      && value.snapshot?.checkedAt === value.batch.checkedAt && value.snapshot.lastAlertAt === value.batch.checkedAt) {
      parseSnapshot(JSON.stringify(value.snapshot));
      return value;
    }
  } catch {
    // Return the same bounded error for malformed JSON and invalid content.
  }
  throw new WatchError('INVALID_SNAPSHOT', 'Некорректная партия bb Watch.');
}

function ingest(batch) {
  try {
    const stdout = execFileSync('bb', ['assistants', 'watch-ingest', '--json'], {
      ...processLimit, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, killSignal: 'SIGKILL',
    });
    const ack = JSON.parse(stdout);
    if (ack.ok === true && ack.batchId === batch.batchId && ack.payloadHash === hash('sha256', JSON.stringify(batch))) return;
  } catch {
    // A lost ACK is safe to retry with the same batch.
  }
  throw new WatchError('INTERNAL', 'Не получено подтверждение записи bb Watch во Входящие.');
}

function deliver(batch) {
  const report = batch.events.map(event => `- ${alertMessage(event)}`).join('\n');
  try {
    execFileSync('bb', ['thread', 'tell', batch.recipientThreadId, '--mode', 'queue', '--message-file', '-'], {
      ...processLimit,
      input: `Ежедневная проверка bb нашла события для пользователя. Верни краткую сводку из этих пунктов. Пройди только по этим фактам, без инструментов и без действий с релизами или PR.\n\n${report}\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      killSignal: 'SIGKILL',
    });
  } catch {
    throw new WatchError('INTERNAL', 'Не удалось доставить уведомление bb Watch.');
  }
}

function saveAtomic(path, contents) {
  const staged = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(staged, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, path);
  } catch (error) {
    try { unlinkSync(staged); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

function lockSnapshot(memoryPath) {
  const directory = dirname(memoryPath);
  const prefix = `${basename(memoryPath).normalize('NFC').toLowerCase()}.lock-`;
  const owner = `${prefix}${process.pid}-${randomUUID()}`;
  const lock = join(directory, owner);
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    // Publish our claim before scanning. Two overlapping writers cannot both
    // miss the other's claim. Names are never reused, even after a crash.
    for (const entry of readdirSync(directory)) {
      if (!entry.startsWith(prefix) || entry === owner) continue;
      const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(entry.slice(prefix.length));
      if (!match || Number(match[1]) > 0x7fffffff) continue;
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        if (error.code === 'ESRCH') {
          try { unlinkSync(join(directory, entry)); } catch (cleanup) {
            if (cleanup.code !== 'ENOENT') throw cleanup;
          }
          continue;
        }
        if (error.code !== 'EPERM') throw error;
      }
      throw new WatchError('INTERNAL', 'Снимок уже обрабатывается другим прогоном bb Watch.');
    }
  } catch (error) {
    unlinkSync(lock);
    throw error;
  }
  return () => unlinkSync(lock);
}

function saveStaging(path, value) {
  const contents = JSON.stringify(value);
  // Leave room for the longest phase so a batch that fits can always advance.
  if (Buffer.byteLength(contents) + 'acknowledged'.length - value.phase.length > watchStagingLimit)
    throw new WatchError('INVALID_SNAPSHOT', 'Партия и снимок bb Watch превышают 256 КиБ.');
  parseWatchStaging(contents);
  saveAtomic(path, contents);
}

function finishDelivery(memoryPath, stagingPath, staged, binding) {
  const { batch } = staged;
  if (batch.projectId !== binding.projectId || batch.automationId !== binding.automationId
    || batch.recipientThreadId !== binding.recipientThreadId) {
    throw new WatchError('INTERNAL', 'Получатель или автоматизация партии bb Watch изменились.');
  }
  if (staged.phase === 'pending') {
    ingest(batch);
    staged.phase = 'acknowledged';
    saveStaging(stagingPath, staged);
  }
  if (staged.phase === 'acknowledged') {
    deliver(batch);
    staged.phase = 'notified';
    saveStaging(stagingPath, staged);
  }
  saveAtomic(memoryPath, `${JSON.stringify(staged.snapshot, null, 2)}\n`);
  unlinkSync(stagingPath);
  console.log(`bb watch: ${batch.events.length} actionable changes sent`);
}

async function main(args) {
  const dryRun = args.length === 1 && args[0] === '--dry-run';
  if (args.length && !dryRun) {
    console.log(JSON.stringify(failureReport(new WatchError('INTERNAL', 'Ожидается запуск без аргументов или с одним --dry-run.'))));
    process.exitCode = 1;
    return;
  }
  let memoryPath = resolve(process.env.BB_WATCH_MEMORY_PATH ?? join('automation', 'bb-watch-memory.json'));
  const configPath = join(dirname(memoryPath), 'bb-watch-config.json');
  const dependencies = {
    readConfig: () => readOptional(configPath, configLimit),
    readSnapshot: () => readOptional(memoryPath, snapshotLimit),
    runGh,
  };
  if (dryRun) {
    const report = await evaluateDryRun(dependencies);
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  memoryPath = join(realpathSync.native(dirname(memoryPath)), basename(memoryPath));
  const stagingPath = memoryPath + watchStagingSuffix;
  const unlock = lockSnapshot(memoryPath);
  try {
    const binding = {
      projectId: process.env.BB_PROJECT_ID,
      automationId: process.env.BB_AUTOMATION_ID,
      recipientThreadId: process.env.BB_WATCH_THREAD_ID,
    };
    const pending = readOptional(stagingPath, watchStagingLimit, true);
    if (pending) {
      finishDelivery(memoryPath, stagingPath, parseWatchStaging(pending), binding);
      return;
    }
    const { previous, current, events } = await evaluate(dependencies, {});
    const lastAlertAt = events.length ? current.checkedAt : previous?.lastAlertAt ?? null;
    const snapshot = { ...current, lastAlertAt };
    const contents = `${JSON.stringify(snapshot, null, 2)}\n`;
    if (Buffer.byteLength(contents) > snapshotLimit) throw new WatchError('INVALID_SNAPSHOT');
    if (!events.length) {
      saveAtomic(memoryPath, contents);
      return;
    }
    if (!identifier(binding.projectId, 'proj_') || !identifier(binding.automationId, 'auto_')
      || !identifier(binding.recipientThreadId, 'thr_')) {
      throw new WatchError('INTERNAL', 'Требуются BB_PROJECT_ID, BB_AUTOMATION_ID и BB_WATCH_THREAD_ID.');
    }
    const batch = { version: 1, batchId: randomUUID(), ...binding, checkedAt: current.checkedAt, events };
    const staged = { batch, phase: 'pending', snapshot };
    saveStaging(stagingPath, staged);
    finishDelivery(memoryPath, stagingPath, staged, binding);
  } finally {
    unlock();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`bb watch failed: ${safeError(error).message}`);
    process.exitCode = 1;
  });
}
