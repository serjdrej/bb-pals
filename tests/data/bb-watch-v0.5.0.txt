import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

export function evaluateAlerts(previous, current) {
  if (!previous) return [];
  const alerts = [];
  const oldReleases = byLowercaseKey(releaseEntries(previous));
  for (const [repo, { tag, url }] of releaseEntries(current)) {
    const old = oldReleases.get(repo.toLowerCase());
    if (old && tag !== old.tag) {
      const label = repo.toLowerCase() === legacyRepo ? 'bb' : repo;
      alerts.push({
        kind: 'release', repo, url,
        text: `Вышел [${label} ${tag}](${url}). Посмотреть изменения и решить, когда обновить сервер.`,
      });
    }
  }
  const oldPulls = byLowercaseKey(Object.entries(previous.pulls));
  for (const [ref, pr] of Object.entries(current.pulls)) {
    const old = oldPulls.get(ref.toLowerCase());
    if (!old) continue;
    const { repo, number } = parsePullRef(ref);
    const url = pr.url;
    const link = `[${ref}](${url})`;
    if (old.state !== pr.state && pr.state === 'MERGED') {
      alerts.push({ kind: 'merged', repo, number, url, text: `${link} принят. Для локального форка проверьте, когда изменение попадёт в релиз.` });
    }
    if (old.state !== pr.state && pr.state === 'CLOSED') {
      alerts.push({ kind: 'closed', repo, number, url, text: `${link} закрыт без слияния. Проверьте причину закрытия.` });
    }
    if (pr.state !== 'OPEN') continue;
    const newReview = pr.changesRequested.some(id => !old.changesRequested.includes(id));
    if (newReview || (pr.reviewDecision === 'CHANGES_REQUESTED' && old.reviewDecision !== pr.reviewDecision)) {
      alerts.push({ kind: 'changes_requested', repo, number, url, text: `${link} получил запрос на правки. Откройте замечания ревью.` });
    }
    if (pr.failures.length && (old.head !== pr.head || pr.failures.some(name => !old.failures.includes(name)))) {
      alerts.push({ kind: 'ci_failed', repo, number, url, text: `В ${link} упала проверка CI. Откройте вкладку Checks.` });
    }
  }
  return alerts;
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
  const alerts = evaluateAlerts(previous, current);
  return { previous, current, alerts, targets: { releases: config.releases.length, pulls: config.pulls.length } };
}

/** Compute a report using only injected reads and an abortable GitHub runner. */
export async function evaluateDryRun(dependencies, options = {}) {
  try {
    const { previous, current, alerts, targets } = await evaluate(dependencies, options);
    return {
      ...reportHeader, ok: true, checkedAt: current.checkedAt, baseline: previous ? 'existing' : 'missing',
      previousCheckedAt: previous?.checkedAt ?? null, targets, alerts, wouldNotify: alerts.length > 0,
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

function readOptional(path, limit) {
  try {
    if (!lstatSync(path).isFile()) throw new Error();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error();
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

function deliver(alerts, threadId) {
  if (!/^thr_[a-zA-Z0-9_-]+$/.test(threadId ?? '')) {
    throw new WatchError('INTERNAL', 'BB_WATCH_THREAD_ID is missing or invalid');
  }
  const report = alerts.map(alert => `- ${alert.text}`).join('\n');
  try {
    execFileSync('bb', ['thread', 'tell', threadId, '--mode', 'queue', '--message-file', '-'], {
      ...processLimit,
      input: `Ежедневная проверка bb нашла события для пользователя. Верни краткую сводку из этих пунктов. Пройди только по этим фактам, без инструментов и без действий с релизами или PR.\n\n${report}\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    throw new WatchError('INTERNAL', 'Не удалось доставить уведомление bb Watch.');
  }
}

function saveSnapshot(path, contents) {
  const staged = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(staged, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(staged, path);
  } catch (error) {
    try { unlinkSync(staged); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

async function main(args) {
  const dryRun = args.length === 1 && args[0] === '--dry-run';
  if (args.length && !dryRun) {
    console.log(JSON.stringify(failureReport(new WatchError('INTERNAL', 'Ожидается запуск без аргументов или с одним --dry-run.'))));
    process.exitCode = 1;
    return;
  }
  const memoryPath = process.env.BB_WATCH_MEMORY_PATH ?? join(process.cwd(), 'automation', 'bb-watch-memory.json');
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
  const { previous, current, alerts } = await evaluate(dependencies, {});
  const lastAlertAt = alerts.length ? current.checkedAt : previous?.lastAlertAt ?? null;
  const contents = `${JSON.stringify({ ...current, lastAlertAt }, null, 2)}\n`;
  if (Buffer.byteLength(contents) > snapshotLimit) throw new WatchError('INVALID_SNAPSHOT');
  if (alerts.length) deliver(alerts, process.env.BB_WATCH_THREAD_ID);
  saveSnapshot(memoryPath, contents);
  if (alerts.length) console.log(`bb watch: ${alerts.length} actionable changes sent`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`bb watch failed: ${safeError(error).message}`);
    process.exitCode = 1;
  });
}
