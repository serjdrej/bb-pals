import type { Locale } from './i18n.ts';
import { serverText } from './server-i18n.ts';
import { createHash } from 'node:crypto';
import { WatchFault } from './automations-adapter.ts';
import { sourceRef, type WatchAlert } from './rpc.ts';
import { compareV2Maps, type BranchState, type Pull, type TagState, type V2SnapshotMaps } from './watcher-v2.ts';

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

const inboxTitles = {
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
    key: createHash('sha256').update(JSON.stringify(identity)).digest('hex'), title: clipped(`${serverText(locale, inboxTitles[kind])} · ${target}`, 120),
    evidence: clipped(evidence, 2000), sourceRef: ref.data, source: 'watch' as const, kind: 'event' as const,
  };
}

/** Signature of the injected `gh` runner used by watcher-engine and github-cli. */
export interface DryRunDependencies {
  /** Return gh stdout. Honor cancellation and reject process timeouts with code ETIMEDOUT. */
  runGh: (args: string[], options: { signal: AbortSignal; timeoutMs: number }) => string | Promise<string>;
}

const legacyRepo = 'get-bb/bb';
const repoPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9._][a-z0-9._-]*(?![\s\S])/i;

export function isGhNotFound(error: unknown) {
  const detail = error as { message?: unknown; stderr?: unknown } | null;
  const text = [detail?.message, detail?.stderr].filter((part): part is string => typeof part === 'string').join('\n');
  return /\bHTTP 404\b|\bNot Found\b/i.test(text);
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
    if (!target) throw new Error('Invalid snapshot.');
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
