import type { Locale } from './i18n.ts';
import { serverText } from './server-i18n.ts';
import type { DryReport, WatchAlert, WatchConfig, WatchErrorCode } from './rpc.ts';
import { collectV2, compareV2Maps, WatchV2Error, type BranchState, type Pull, type TagState, type V2SnapshotMaps } from './watcher-v2.ts';

type Release = { tag: string; url: string };

export type WatchSample = {
  pulls: Record<string, Pull>;
  tags?: Record<string, TagState[]>;
  branches?: Record<string, BranchState>;
  repoPulls?: Record<string, Record<string, Pull>>;
} & (
  | { release: Release; releases?: never }
  | { release?: Release; releases: Record<string, Release | null> }
);

export type WatchSnapshot = WatchSample & {
  schemaVersion: 1 | 2;
  checkedAt: string;
  lastAlertAt: string | null;
};

type ReleaseObject = { repo: string; url: string };
type PullObject = ReleaseObject & { number: number };
type BranchObject = ReleaseObject & { branch: string };
type PullState = Pull['state'];
export type WatchEvent =
  | { kind: 'release' | 'tag'; object: ReleaseObject; evidence: { tag: string } }
  | { kind: 'branch_commits'; object: BranchObject; evidence: { from: string; to: string; count: number; subjects: string[] } }
  | { kind: 'pr_opened'; object: PullObject; evidence: { head: string } }
  | { kind: 'merged'; object: PullObject; evidence: { from: PullState; to: 'MERGED' } }
  | { kind: 'closed'; object: PullObject; evidence: { from: PullState; to: 'CLOSED' } }
  | { kind: 'changes_requested'; object: PullObject; evidence: { reviewIds: string[] } }
  | { kind: 'ci_failed'; object: PullObject; evidence: { head: string; failures: string[] } };

export type WatchBatch = {
  version: 1;
  batchId: string;
  projectId: string;
  automationId: string;
  recipientThreadId: string;
  checkedAt: string;
  events: WatchEvent[];
};

type FileContents = string | Uint8Array | null;
type Read = () => FileContents | Promise<FileContents>;
export interface DryRunDependencies {
  /** Return null for an absent file, or throw for any other read error. */
  readConfig: Read;
  readSnapshot: Read;
  /** Return gh stdout. Honor cancellation and reject process timeouts with code ETIMEDOUT. */
  runGh: (args: string[], options: { signal: AbortSignal; timeoutMs: number }) => string | Promise<string>;
}

export type DryRunError = {
  version: 1;
  mode: 'dry-run';
  ok: false;
  code: Extract<WatchErrorCode, 'INVALID_CONFIG' | 'INVALID_SNAPSHOT' | 'GITHUB' | 'TIMEOUT' | 'INTERNAL'>;
  message: string;
};

const legacyRepo = 'get-bb/bb';
const defaultConfig: WatchConfig = {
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
const githubTimeoutMs = 25_000;
const concurrency = 4;
const prFields = 'state,reviewDecision,reviews,statusCheckRollup,url,headRefOid';
const releaseFields = '{tag: .tag_name, url: .html_url}';
const repositoryFields = '{full_name: .full_name}';
const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const pullStates = new Set<unknown>(['OPEN', 'MERGED', 'CLOSED']);
const repoPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9._][a-z0-9._-]*(?![\s\S])/i;
const messages = {
  INVALID_CONFIG: 'Не удалось прочитать корректный конфиг bb Watch.',
  INVALID_SNAPSHOT: 'Не удалось прочитать корректный снимок bb Watch.',
  GITHUB: 'Не удалось получить данные из GitHub через gh.',
  TIMEOUT: 'Истекло время ожидания данных GitHub.',
  INTERNAL: 'Не удалось выполнить проверку bb Watch.',
};
const reportHeader = { version: 1, mode: 'dry-run' } as const;
type ErrorCode = DryRunError['code'];
type DryRunOptions = { signal?: AbortSignal; timeoutMs?: number; now?: () => Date; locale?: Locale };

class WatchError extends Error {
  readonly code: ErrorCode;
  readonly params?: Record<string, string | number>;

  constructor(code: ErrorCode, message = messages[code], params?: Record<string, string | number>) {
    super(message);
    this.code = code;
    this.params = params;
  }
}

class GithubNotFound extends Error {}

export function isGhNotFound(error: unknown) {
  const detail = error as { message?: unknown; stderr?: unknown } | null;
  const text = [detail?.message, detail?.stderr].filter((part): part is string => typeof part === 'string').join('\n');
  return /\bHTTP 404\b|\bNot Found\b/i.test(text);
}

export function githubTargetFault(target: string) {
  return new WatchError('GITHUB', 'Не удалось получить данные GitHub для {target}.', { target });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isRepo(value: unknown): value is string {
  if (typeof value !== 'string' || !repoPattern.test(value)) return false;
  const [owner, repo] = value.split('/');
  return owner.length <= 39 && repo.length <= 100 && repo !== '.' && repo !== '..';
}

function isPullNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function pullRef({ repo, number }: { repo: string; number: number }) {
  return `${repo}#${number}`;
}

function parsePullRef(ref: string) {
  const [repo, digits] = ref.split('#');
  const number = Number(digits);
  return isRepo(repo) && isPullNumber(number) && pullRef({ repo, number }) === ref ? { repo, number } : null;
}

function isRepoUrl(value: unknown, repo: string): value is string {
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

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

function repoPath(value: unknown, repo: string) {
  if (!isRepoUrl(value, repo)) return null;
  try {
    const url = new URL(value as string);
    if (url.search || url.hash) return null;
    return decodeURIComponent(url.pathname.split('/').slice(3).join('/'));
  } catch { return null; }
}

function isRelease(value: unknown, repo: string): value is Release {
  if (!isObject(value) || typeof value.tag !== 'string' || value.tag.length === 0) return false;
  const path = repoPath(value.url, repo);
  return path !== null && path.startsWith('releases/tag/') && path.slice('releases/tag/'.length) === value.tag;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function isPullSnapshot(value: unknown, repo: string, number?: number): value is Pull {
  if (!isObject(value) || !pullStates.has(value.state) || typeof value.head !== 'string' || value.head.length === 0
    || typeof value.reviewDecision !== 'string' || !isStringArray(value.changesRequested) || !isStringArray(value.failures)) return false;
  const path = repoPath(value.url, repo);
  const match = path && /^pull\/([1-9]\d*)$/.exec(path);
  return match !== null && match !== undefined && (number === undefined || Number(match[1]) === number);
}

function isUnique(values: string[]) {
  return new Set(values.map(value => value.toLowerCase())).size === values.length;
}

function parseJson(contents: NonNullable<FileContents>, limit: number, code: ErrorCode): unknown {
  try {
    const bytes = typeof contents === 'string' ? Buffer.from(contents) : contents;
    if (bytes.byteLength > limit) throw new WatchError(code);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new WatchError(code);
  }
}

function isBranch(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value)
    && !value.includes('..') && !value.includes('@{') && !value.endsWith('.') && !value.endsWith('.lock')
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** Parse a sidecar verbatim, or select the built-in targets when it is absent. */
export function parseWatchConfig(contents: FileContents): WatchConfig {
  if (contents === null) return structuredClone(defaultConfig);
  const config = parseJson(contents, configLimit, 'INVALID_CONFIG');
  const validPulls = (pulls: unknown): pulls is WatchConfig['pulls'] => Array.isArray(pulls) && pulls.length <= 30
    && pulls.every((pull): pull is WatchConfig['pulls'][number] => hasKeys(pull, ['repo', 'number']) && isRepo(pull.repo) && isPullNumber(pull.number))
    && isUnique(pulls.map(pullRef));
  if (hasKeys(config, ['version', 'releases', 'pulls']) && config.version === 1
      && Array.isArray(config.releases) && config.releases.length <= 10
      && config.releases.length + (Array.isArray(config.pulls) ? config.pulls.length : 0) > 0
      && config.releases.every(isRepo) && isUnique(config.releases) && validPulls(config.pulls)) {
    return { version: 1, releases: config.releases, pulls: config.pulls };
  }
  if (hasKeys(config, ['version', 'releases', 'tags', 'branches', 'pulls', 'repoPulls']) && config.version === 2
      && Array.isArray(config.releases) && config.releases.length <= 10 && config.releases.every(isRepo) && isUnique(config.releases)
      && Array.isArray(config.tags) && config.tags.length <= 10 && config.tags.every(isRepo) && isUnique(config.tags)
      && Array.isArray(config.repoPulls) && config.repoPulls.length <= 10 && config.repoPulls.every(isRepo) && isUnique(config.repoPulls)
      && Array.isArray(config.branches) && config.branches.length <= 10
      && config.branches.every((target): target is { repo: string; branch: string } => hasKeys(target, ['repo', 'branch']) && isRepo(target.repo) && isBranch(target.branch))
      && new Set(config.branches.map(target => target.repo.toLowerCase() + '@' + target.branch)).size === config.branches.length
      && validPulls(config.pulls)) {
    const total = config.releases.length + config.tags.length + config.branches.length + config.pulls.length + config.repoPulls.length;
    if (total > 0 && total <= 40) return config as WatchConfig;
  }
  throw new WatchError('INVALID_CONFIG');
}

function parseSnapshot(contents: FileContents): WatchSnapshot | null {
  if (contents === null) return null;
  const snapshot = parseJson(contents, snapshotLimit, 'INVALID_SNAPSHOT');
  if (!isObject(snapshot) || (snapshot.schemaVersion !== 1 && snapshot.schemaVersion !== 2) || !isTimestamp(snapshot.checkedAt)
      || (snapshot.lastAlertAt !== null && !isTimestamp(snapshot.lastAlertAt))
      || !isObject(snapshot.pulls) || (!Object.hasOwn(snapshot, 'release') && !Object.hasOwn(snapshot, 'releases'))
      || (Object.hasOwn(snapshot, 'release') && !isRelease(snapshot.release, legacyRepo))) {
    throw new WatchError('INVALID_SNAPSHOT');
  }
  if (Object.hasOwn(snapshot, 'releases')) {
    if (!isObject(snapshot.releases) || !isUnique(Object.keys(snapshot.releases))
        || !Object.entries(snapshot.releases).every(([repo, release]) => isRepo(repo) && (release === null || isRelease(release, repo)))) {
      throw new WatchError('INVALID_SNAPSHOT');
    }
  }
  if (!isUnique(Object.keys(snapshot.pulls)) || !Object.entries(snapshot.pulls).every(([ref, pull]) => {
    const target = parsePullRef(ref);
    return target && isPullSnapshot(pull, target.repo, target.number);
  })) {
    throw new WatchError('INVALID_SNAPSHOT');
  }
  if (snapshot.schemaVersion === 2) {
    if (!Object.hasOwn(snapshot, 'tags') && !Object.hasOwn(snapshot, 'branches') && !Object.hasOwn(snapshot, 'repoPulls'))
      throw new WatchError('INVALID_SNAPSHOT');
    const validTags = !Object.hasOwn(snapshot, 'tags') || (isObject(snapshot.tags) && Object.entries(snapshot.tags).every(([repo, values]) =>
      isRepo(repo) && Array.isArray(values) && values.length <= 5 && values.every(value => isRelease(value, repo))));
    const validBranches = !Object.hasOwn(snapshot, 'branches') || (isObject(snapshot.branches) && Object.entries(snapshot.branches).every(([key, value]) => {
      const at = key.lastIndexOf('@');
      const repo = key.slice(0, at), branch = key.slice(at + 1);
      return at > 0 && isRepo(repo) && isBranch(branch) && isObject(value)
        && typeof value.headOid === 'string' && /^[a-f0-9]{40}$/i.test(value.headOid) && repoPath(value.url, repo) === 'tree/' + branch
        && Array.isArray(value.commits) && value.commits.length <= 5
        && value.commits.every(commit => isObject(commit) && typeof commit.oid === 'string' && /^[a-f0-9]{40}$/i.test(commit.oid)
          && typeof commit.subject === 'string' && commit.subject.length <= 180);
    }));
    const validRepoPulls = !Object.hasOwn(snapshot, 'repoPulls') || (isObject(snapshot.repoPulls) && Object.entries(snapshot.repoPulls).every(([repo, values]) =>
      isRepo(repo) && isObject(values) && Object.entries(values).every(([number, pull]) => isPullNumber(Number(number)) && String(Number(number)) === number
        && isPullSnapshot(pull, repo, Number(number)))));
    if (!validTags || !validBranches || !validRepoPulls) throw new WatchError('INVALID_SNAPSHOT');
  }
  return snapshot as WatchSnapshot;
}

function releaseEntries(snapshot: WatchSample): [string, Release | null][] {
  if (snapshot.releases) return Object.entries(snapshot.releases);
  return snapshot.release ? [[legacyRepo, snapshot.release]] : [];
}

function byLowercaseKey<T>(entries: [string, T][]) {
  return new Map(entries.map(([key, value]) => [key.toLowerCase(), value]));
}

function compareSnapshots(previous: WatchSample | null, current: WatchSample): WatchEvent[] {
  if (!previous) return [];
  const alerts: WatchEvent[] = [];
  const oldReleases = byLowercaseKey(releaseEntries(previous));
  for (const [repo, release] of releaseEntries(current)) {
    if (!release) continue;
    const key = repo.toLowerCase();
    if (!oldReleases.has(key)) continue;
    const old = oldReleases.get(key);
    if (old === null || old?.tag !== release.tag) {
      alerts.push({ kind: 'release', object: { repo, url: release.url }, evidence: { tag: release.tag } });
    }
  }
  const oldPulls = byLowercaseKey(Object.entries(previous.pulls));
  for (const [ref, pr] of Object.entries(current.pulls)) {
    const old = oldPulls.get(ref.toLowerCase());
    if (!old) continue;
    const target = parsePullRef(ref);
    if (!target) throw new WatchError('INVALID_SNAPSHOT');
    const object = { ...target, url: pr.url };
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
  if (current.tags || current.branches || current.repoPulls) {
    const maps = (sample: WatchSample): V2SnapshotMaps => ({
      releases: sample.releases ?? {}, pulls: sample.pulls,
      tags: sample.tags ?? {}, branches: sample.branches ?? {}, repoPulls: sample.repoPulls ?? {},
    });
    alerts.push(...compareV2Maps(maps(current), maps(previous), 'checkedAt').map(({ transitionId: _transitionId, ...event }) => event));
  }
  const deduped: WatchEvent[] = [], seen = new Set<string>();
  for (const alert of alerts) {
    const number = 'number' in alert.object ? alert.object.number : null;
    const key = number === null ? null : `${alert.object.repo.toLowerCase()}#${number}:${alert.kind}`;
    if (key === null || !seen.has(key)) {
      if (key !== null) seen.add(key);
      deduped.push(alert);
    }
  }
  return deduped;
}

function alertMessage({ kind, object, evidence }: WatchEvent, locale: Locale) {
  const { repo, url } = object;
  const link = 'number' in object ? `[${pullRef(object)}](${url})` : '';
  switch (kind) {
    case 'release': {
      const label = repo.toLowerCase() === legacyRepo ? 'bb' : repo;
      return serverText(locale, 'Вышел {link}. Посмотреть изменения и решить, когда обновить сервер.', { link: `[${label} ${evidence.tag}](${url})` });
    }
    case 'tag':
      return serverText(locale, 'Вышел тег {link}. Проверьте изменения перед обновлением.', { link: `[${repo} ${evidence.tag}](${url})` });
    case 'branch_commits':
      return serverText(locale, 'Ветка {link} получила новые коммиты ({count}): {subjects}', {
        link: `[${repo}@${object.branch}](${url})`, count: evidence.count,
        subjects: evidence.subjects.slice(0, 5).join('; ') || evidence.to.slice(0, 7),
      });
    case 'pr_opened': return serverText(locale, 'Открыт {link}. Проверьте новый PR.', { link });
    case 'merged': return serverText(locale, '{link} принят. Для локального форка проверьте, когда изменение попадёт в релиз.', { link });
    case 'closed': return serverText(locale, '{link} закрыт без слияния. Проверьте причину закрытия.', { link });
    case 'changes_requested': return serverText(locale, '{link} получил запрос на правки. Откройте замечания ревью.', { link });
    case 'ci_failed': return serverText(locale, 'В {link} упала проверка CI. Откройте вкладку Checks.', { link });
  }
}

const asAlert = (event: WatchEvent, locale: Locale): WatchAlert => ({ kind: event.kind, ...event.object, text: alertMessage(event, locale) });

export function compareWatchEvents(previous: WatchSample | null, current: WatchSample): WatchEvent[] {
  return compareSnapshots(previous, current);
}

export function alertForEvent(event: WatchEvent, locale: Locale = 'en'): WatchAlert {
  return asAlert(event, locale);
}

export function evaluateAlerts(previous: WatchSample | null, current: WatchSample, locale: Locale = 'en'): WatchAlert[] {
  return compareSnapshots(previous, current).map(event => asAlert(event, locale));
}

export function findAlerts(previous: WatchSample, current: WatchSample, locale: Locale = 'en'): string[] {
  return evaluateAlerts(previous, current, locale).map(alert => alert.text);
}

function decodePull(pr: unknown, repo: string, number?: number): Pull {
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
  if (!isPullSnapshot(pull, repo, number)) throw new WatchError('GITHUB');
  return pull;
}

function isDefaultConfig(config: WatchConfig) {
  const releases = new Set(config.releases.map(repo => repo.toLowerCase()));
  const pulls = new Set(config.pulls.map(pull => pullRef(pull).toLowerCase()));
  return releases.size === 1 && releases.has(legacyRepo) && pulls.size === defaultConfig.pulls.length
    && defaultConfig.pulls.every(pull => pulls.has(pullRef(pull)));
}

async function collect(config: WatchConfig, runGh: DryRunDependencies['runGh'], { signal, timeoutMs = deadlineMs }: DryRunOptions) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const failed = new AbortController();
  const collectionSignal = AbortSignal.any(signal ? [deadline, failed.signal, signal] : [deadline, failed.signal]);
  const releases: Record<string, Release | null> = {};
  const pulls: Record<string, Pull> = {};
  const jobs = [
    ...config.releases.map(repo => async () => {
      try {
        const release = await github(['api', `repos/${repo}/releases/latest`, '--jq', releaseFields], repo, true);
        if (!isRelease(release, repo)) throw githubTargetFault(repo);
        releases[repo] = { tag: release.tag, url: release.url };
      } catch (error) {
        if (!(error instanceof GithubNotFound)) throw error;
        try {
          const data = await github(['api', `repos/${repo}`, '--jq', repositoryFields], repo) as { full_name?: unknown } | null;
          if (typeof data?.full_name !== 'string' || data.full_name.toLowerCase() !== repo.toLowerCase()) throw new Error();
          releases[repo] = null;
        } catch (verification) {
          if (verification instanceof WatchError && verification.code === 'TIMEOUT') throw verification;
          throw githubTargetFault(repo);
        }
      }
    }),
    ...config.pulls.map(target => async () => {
      const { repo, number } = target;
      const ref = pullRef(target);
      pulls[ref] = decodePull(await github(['pr', 'view', String(number), '--repo', repo, '--json', prFields], ref), repo, number);
    }),
  ];

  async function github(args: string[], target: string, releaseNotFound = false) {
    collectionSignal.throwIfAborted();
    try {
      const output = await runGh(args, { signal: collectionSignal, timeoutMs: Math.min(timeoutMs, githubTimeoutMs) });
      collectionSignal.throwIfAborted();
      return parseJson(output, snapshotLimit, 'GITHUB');
    } catch (error) {
      if (error instanceof WatchError) throw error;
      const timedOut = deadline.aborted || signal?.aborted || (error as NodeJS.ErrnoException | null)?.code === 'ETIMEDOUT';
      if (timedOut) throw new WatchError('TIMEOUT');
      if (releaseNotFound && isGhNotFound(error)) throw new GithubNotFound();
      throw githubTargetFault(target);
    }
  }

  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (!collectionSignal.aborted && next < jobs.length) {
      await jobs[next++]();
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
    releases: Object.fromEntries(config.releases.map(repo => [repo, releases[repo]])),
    pulls: Object.fromEntries(config.pulls.map(pull => [pullRef(pull), pulls[pullRef(pull)]])),
  };
}

async function readInput(read: Read, code: ErrorCode) {
  try {
    return await read();
  } catch {
    throw new WatchError(code);
  }
}

async function evaluate({ readConfig, readSnapshot, runGh }: DryRunDependencies, options: DryRunOptions) {
  if (options.signal?.aborted) throw new WatchError('TIMEOUT');
  const config = parseWatchConfig(await readInput(readConfig, 'INVALID_CONFIG'));
  const previous = parseSnapshot(await readInput(readSnapshot, 'INVALID_SNAPSHOT'));
  const legacyFormat = config.version === 1 && isDefaultConfig(config);
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  if (config.version === 2) {
    const timeoutMs = options.timeoutMs ?? deadlineMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const runner = async (args: string[]) => {
      try {
        signal.throwIfAborted();
        const output = await runGh(args, { signal, timeoutMs: Math.min(timeoutMs, githubTimeoutMs) });
        signal.throwIfAborted();
        return output;
      } catch (error) {
        const timedOut = timeout.aborted || options.signal?.aborted || (error as NodeJS.ErrnoException | null)?.code === 'ETIMEDOUT';
        if (timedOut) throw new WatchV2Error('TIMEOUT', 'Timed out waiting for GitHub data.');
        throw error;
      }
    };
    let maps: V2SnapshotMaps;
    try {
      maps = await collectV2(config, runner);
    } catch (error) {
      if (error instanceof WatchV2Error) {
        if (error.code === 'TIMEOUT') throw new WatchError('TIMEOUT');
        throw githubTargetFault(error.target ?? 'repository');
      }
      throw error;
    }
    const current: WatchSample = { ...maps };
    const events = compareSnapshots(previous, current);
    return { previous, checkedAt, events, targets: {
      releases: config.releases.length, pulls: config.pulls.length, tags: config.tags.length,
      branches: config.branches.length, repoPulls: config.repoPulls.length,
    } };
  }
  const { releases, pulls } = await collect(legacyFormat ? defaultConfig : config, runGh, options);
  const legacyRelease = releases[legacyRepo];
  const current = legacyFormat && legacyRelease ? { release: legacyRelease, pulls } : { releases, pulls };
  const events = compareSnapshots(previous, current);
  return { previous, checkedAt, events, targets: { releases: config.releases.length, pulls: config.pulls.length } };
}

/** Compute a report using only injected reads and an abortable GitHub runner. */
export async function evaluateDryRun(dependencies: DryRunDependencies, options: DryRunOptions = {}): Promise<DryReport | DryRunError> {
  const locale = options.locale ?? 'en';
  try {
    const { previous, checkedAt, events, targets } = await evaluate(dependencies, options);
    return {
      ...reportHeader, ok: true, checkedAt, baseline: previous ? 'existing' : 'missing',
      previousCheckedAt: previous?.checkedAt ?? null, targets, alerts: events.map(event => asAlert(event, locale)), wouldNotify: events.length > 0,
    };
  } catch (error) {
    return failureReport(error, locale);
  }
}

function safeError(error: unknown) {
  return error instanceof WatchError ? error : new WatchError('INTERNAL');
}

function failureReport(error: unknown, locale: Locale): DryRunError {
  const { code, message, params } = safeError(error);
  return { ...reportHeader, ok: false, code, message: serverText(locale, message, params) };
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0 && !/\p{Cc}/u.test(value);
}

function identifier(value: unknown, prefix: string): value is string {
  return boundedString(value, 128) && value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(value.slice(prefix.length));
}

function validEvent({ kind, object, evidence }: Record<'kind' | 'object' | 'evidence', unknown>) {
  const releaseLike = kind === 'release' || kind === 'tag';
  const keys = releaseLike ? ['repo', 'url'] : kind === 'branch_commits' ? ['repo', 'branch', 'url'] : ['repo', 'number', 'url'];
  if (!hasKeys(object, keys) || !isRepo(object.repo) || !boundedString(object.url, 2048) || !isRepoUrl(object.url, object.repo)) return false;
  const url = new URL(object.url);
  if (url.search || url.hash) return false;
  const target = url.pathname.split('/').slice(3).join('/');
  if (releaseLike) {
    try {
      return hasKeys(evidence, ['tag']) && boundedString(evidence.tag, 256)
        && target.startsWith('releases/tag/') && decodeURIComponent(target.slice('releases/tag/'.length)) === evidence.tag;
    } catch { return false; }
  }
  if (kind === 'branch_commits') {
    const compare = /^compare\/([0-9a-f]{7,40})\.\.\.([0-9a-f]{7,40})$/.exec(target);
    return isBranch(object.branch) && compare !== null
      && hasKeys(evidence, ['from', 'to', 'count', 'subjects']) && typeof evidence.from === 'string' && typeof evidence.to === 'string'
      && /^[a-f0-9]{40}$/i.test(evidence.from) && /^[a-f0-9]{40}$/i.test(evidence.to)
      && evidence.from.startsWith(compare[1]) && evidence.to.startsWith(compare[2])
      && typeof evidence.count === 'number' && Number.isInteger(evidence.count) && evidence.count >= 0 && evidence.count <= 5
      && Array.isArray(evidence.subjects) && evidence.subjects.length <= evidence.count
      && evidence.subjects.every(subject => boundedString(subject, 180));
  }
  if (kind === 'pr_opened') {
    return hasKeys(evidence, ['head']) && typeof evidence.head === 'string' && /^[a-f0-9]{40}$/i.test(evidence.head)
      && 'number' in object && isPullNumber(object.number) && target === `pull/${object.number}`;
  }
  if (!('number' in object) || !isPullNumber(object.number) || target !== `pull/${object.number}`) return false;
  const strings = (items: unknown, max: number): items is string[] => Array.isArray(items) && items.length <= 256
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

function validBatch(batch: unknown): batch is WatchBatch {
  return hasKeys(batch, ['version', 'batchId', 'projectId', 'automationId', 'recipientThreadId', 'checkedAt', 'events'])
    && batch.version === 1 && typeof batch.batchId === 'string'
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(batch.batchId)
    && identifier(batch.projectId, 'proj_') && identifier(batch.automationId, 'auto_')
    && identifier(batch.recipientThreadId, 'thr_') && isTimestamp(batch.checkedAt)
    && Array.isArray(batch.events) && batch.events.length > 0 && batch.events.length <= 100
    && batch.events.every(event => hasKeys(event, ['kind', 'object', 'evidence']) && validEvent(event))
    && new Set(batch.events.map(event => JSON.stringify([event.object.repo.toLowerCase(), event.object.number ?? null, 'branch' in event.object ? event.object.branch : null, 'tag' in event.evidence ? event.evidence.tag : null, event.kind])))
      .size === batch.events.length;
}

/** Validate the fixed staging file read by the Inbox CLI. */
type WatchStaging = { batch: WatchBatch; phase: 'pending' | 'acknowledged' | 'notified'; snapshot: WatchSnapshot };
export function parseWatchStaging(contents: NonNullable<FileContents>): WatchStaging {
  try {
    const value = parseJson(contents, watchStagingLimit, 'INVALID_SNAPSHOT');
    if (hasKeys(value, ['batch', 'phase', 'snapshot']) && validBatch(value.batch)
      && (value.phase === 'pending' || value.phase === 'acknowledged' || value.phase === 'notified')) {
      const snapshot = parseSnapshot(JSON.stringify(value.snapshot));
      if (snapshot?.checkedAt === value.batch.checkedAt && snapshot.lastAlertAt === value.batch.checkedAt)
        return { batch: value.batch, phase: value.phase, snapshot };
    }
  } catch {
    // Return the same bounded error for malformed JSON and invalid content.
  }
  throw new WatchError('INVALID_SNAPSHOT', 'Некорректная партия bb Watch.');
}
