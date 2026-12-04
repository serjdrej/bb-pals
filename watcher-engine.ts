import type { Locale } from './i18n.ts';
import { z } from 'zod';
import { alertForEvent, compareWatchEvents, evaluateAlerts, isGhNotFound, type DryRunDependencies, type WatchEvent } from './watch-evaluator.ts';
import { collectV2, WatchV2Error } from './watcher-v2.ts';
import { WatchFault } from './automations-adapter.ts';
import { watchConfig, githubRepo, githubSourceMatches, type WatchConfig } from './rpc.ts';

const legacyRepo = 'get-bb/bb';
const snapshotLimit = 4 * 1024 * 1024;
const releaseFields = '{tag: .tag_name, url: .html_url}';
const repositoryFields = '{full_name: .full_name}';
const prFields = 'state,reviewDecision,reviews,statusCheckRollup,url,headRefOid,mergedAt,closedAt,updatedAt';
const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const stamp = z.iso.datetime();
const state = z.enum(['OPEN', 'MERGED', 'CLOSED']);
const repo = githubRepo;
const text = z.string().min(1).max(256).refine(value => !/\p{Cc}/u.test(value));
const release = z.object({ tag: text, url: z.string().max(2048) });
const pull = z.object({
  state, url: z.string().max(2048), head: text, reviewDecision: z.string(),
  changesRequested: z.array(text), failures: z.array(text),
  mergedAt: stamp.nullable().optional(), closedAt: stamp.nullable().optional(), updatedAt: stamp.optional(),
});
const tag = z.object({ tag: text, url: z.string().max(2048) });
const branchState = z.object({
  headOid: z.string().regex(/^[a-f0-9]{40}$/i), url: z.string().max(2048),
  commits: z.array(z.object({ oid: z.string().regex(/^[a-f0-9]{40}$/i), subject: z.string().max(180) })).max(5),
});
const snapshot = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]), checkedAt: stamp, lastAlertAt: stamp.nullable(),
  releases: z.record(repo, release.nullable()).optional(), release: release.optional(), pulls: z.record(z.string(), pull),
  tags: z.record(repo, z.array(tag).max(5)).optional(),
  branches: z.record(z.string(), branchState).optional(),
  repoPulls: z.record(repo, z.record(z.string(), pull)).optional(),
});
type Snapshot = z.infer<typeof snapshot>;
type Pull = z.infer<typeof pull>;

const prResponse = z.object({
  state, url: pull.shape.url, headRefOid: text, reviewDecision: z.string(),
  reviews: z.array(z.object({ state: text, id: text.optional() })).refine(reviews =>
    reviews.every(review => review.state !== 'CHANGES_REQUESTED' || !!review.id)),
  statusCheckRollup: z.array(z.object({
    conclusion: z.string().nullish(), state: z.string().nullish(), status: z.string().nullish(),
    name: text.nullish(), context: text.nullish(),
  }).refine(check => typeof (check.conclusion ?? check.state ?? check.status) === 'string')),
  mergedAt: stamp.nullable(), closedAt: stamp.nullable(), updatedAt: stamp,
}).refine(pr => (pr.state !== 'MERGED' || pr.mergedAt !== null) &&
  (pr.state !== 'CLOSED' || pr.closedAt !== null));

function parseJson(contents: string | Uint8Array, limit: number, code: 'INVALID_CONFIG' | 'INVALID_SNAPSHOT' | 'GITHUB'): unknown {
  try {
    const bytes = typeof contents === 'string' ? Buffer.from(contents) : contents;
    if (bytes.byteLength > limit) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new WatchFault(code);
  }
}

export function parseConfig(input: unknown): WatchConfig {
  const value = typeof input === 'string' || input instanceof Uint8Array
    ? parseJson(input, 32 * 1024, 'INVALID_CONFIG') : input;
  const config = watchConfig.safeParse(value);
  if (!config.success) throw new WatchFault('INVALID_CONFIG');
  return config.data;
}

function pullTarget(ref: string) {
  const [name, digits] = ref.split('#');
  const number = Number(digits);
  if (!repo.safeParse(name).success || !Number.isSafeInteger(number) || number < 1 || `${name}#${number}` !== ref)
    throw new WatchFault('INVALID_SNAPSHOT');
  return { repo: name, number };
}

function lowerMap<T>(entries: [string, T][]) {
  return new Map(entries.map(([key, value]) => [key.toLowerCase(), value]));
}

export function parseSnapshot(contents: string | Uint8Array | null) {
  if (contents === null) return null;
  const result = snapshot.safeParse(parseJson(contents, snapshotLimit, 'INVALID_SNAPSHOT'));
  if (!result.success) throw new WatchFault('INVALID_SNAPSHOT');
  const value = result.data;
  if (!value.releases && !value.release) throw new WatchFault('INVALID_SNAPSHOT');
  const releases = Object.entries(value.releases ?? {});
  const pulls = Object.entries(value.pulls);
  if (lowerMap(releases).size !== releases.length || lowerMap(pulls).size !== pulls.length ||
    (value.release && !githubSourceMatches(value.release.url, legacyRepo, 'releases/tag/' + value.release.tag)) ||
    releases.some(([name, release]) => release !== null && !githubSourceMatches(release.url, name, 'releases/tag/' + release.tag)) ||
    pulls.some(([ref, pull]) => {
      const target = pullTarget(ref);
      return !githubSourceMatches(pull.url, target.repo, 'pull/' + target.number);
    })) throw new WatchFault('INVALID_SNAPSHOT');
  if (value.schemaVersion === 2) {
    const invalidTags = Object.entries(value.tags ?? {}).some(([name, values]) =>
      values.some(entry => !githubSourceMatches(entry.url, name, 'releases/tag/' + entry.tag)));
    const invalidBranches = Object.entries(value.branches ?? {}).some(([key, entry]) => {
      const at = key.lastIndexOf('@');
      const name = key.slice(0, at), branch = key.slice(at + 1);
      return at <= 0 || !branch || !githubSourceMatches(entry.url, name, 'tree/' + branch);
    });
    const invalidRepoPulls = Object.entries(value.repoPulls ?? {}).some(([name, values]) =>
      Object.entries(values).some(([number, entry]) => !/^[1-9]\d*$/.test(number)
        || !githubSourceMatches(entry.url, name, 'pull/' + number)));
    if (invalidTags || invalidBranches || invalidRepoPulls) throw new WatchFault('INVALID_SNAPSHOT');
  }
  return value;
}

export function snapshotReleases(sample: Snapshot) {
  return sample.releases ?? (sample.release ? { [legacyRepo]: sample.release } : {});
}

export async function collect(config: WatchConfig, runGh: DryRunDependencies['runGh'],
  { signal, now, timeoutMs = 90_000 }: { signal?: AbortSignal; now: () => Date; timeoutMs?: number }): Promise<Snapshot> {
  const stop = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([stop.signal, timeout, ...(signal ? [signal] : [])]);
  class GithubNotFound extends Error {}
  function githubTargetFault(target: string) {
    return new WatchFault('GITHUB', 'Не удалось получить данные GitHub для {target}.', undefined, { target });
  }
  async function github(args: string[], target: string, releaseNotFound = false) {
    try {
      combined.throwIfAborted();
      const output = await runGh(args, { signal: combined, timeoutMs: Math.min(timeoutMs, 25_000) });
      combined.throwIfAborted();
      return parseJson(output, snapshotLimit, 'GITHUB');
    } catch (error) {
      if (error instanceof WatchFault) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (timeout.aborted || signal?.aborted || code === 'TIMEOUT' || code === 'ETIMEDOUT') throw new WatchFault('TIMEOUT');
      if (releaseNotFound && isGhNotFound(error)) throw new GithubNotFound();
      throw githubTargetFault(target);
    }
  }
  if (config.version === 2) {
    const runner = async (args: string[]) => {
      try {
        combined.throwIfAborted();
        const output = await runGh(args, { signal: combined, timeoutMs: Math.min(timeoutMs, 25_000) });
        combined.throwIfAborted();
        return output;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (timeout.aborted || signal?.aborted || code === 'TIMEOUT' || code === 'ETIMEDOUT')
          throw new WatchV2Error('TIMEOUT', 'Timed out waiting for GitHub data.');
        throw error;
      }
    };
    try {
      const maps = await collectV2(config, runner);
      const normalize = (value: typeof maps.pulls[string]): Pull => ({
        state: value.state, url: value.url, head: value.head, reviewDecision: value.reviewDecision,
        changesRequested: value.changesRequested, failures: value.failures,
      });
      return { schemaVersion: 2, checkedAt: now().toISOString(), lastAlertAt: null,
        releases: maps.releases, tags: maps.tags, branches: maps.branches,
        pulls: Object.fromEntries(Object.entries(maps.pulls).map(([key, value]) => [key, normalize(value)])),
        repoPulls: Object.fromEntries(Object.entries(maps.repoPulls).map(([repoName, values]) =>
          [repoName, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, normalize(value)]))])),
      };
    } catch (error) {
      if (error instanceof WatchV2Error) {
        if (error.code === 'TIMEOUT') throw new WatchFault('TIMEOUT');
        throw githubTargetFault(error.target ?? 'repository');
      }
      throw error;
    }
  }
  const releases: Record<string, z.infer<typeof release> | null> = {};
  const pulls: Record<string, Pull> = {};
  const jobs = [
    ...config.releases.map(name => async () => {
      try {
        const data = release.safeParse(await github(['api', `repos/${name}/releases/latest`, '--jq', releaseFields], name, true));
        if (!data.success || !githubSourceMatches(data.data.url, name, 'releases/tag/' + data.data.tag)) throw githubTargetFault(name);
        releases[name] = data.data;
      } catch (error) {
        if (!(error instanceof GithubNotFound)) throw error;
        try {
          const data = await github(['api', `repos/${name}`, '--jq', repositoryFields], name) as { full_name?: unknown } | null;
          if (typeof data?.full_name !== 'string' || data.full_name.toLowerCase() !== name.toLowerCase()) throw new Error();
          releases[name] = null;
        } catch (verification) {
          if (verification instanceof WatchFault && verification.code === 'TIMEOUT') throw verification;
          throw githubTargetFault(name);
        }
      }
    }),
    ...config.pulls.map(({ repo, number }) => async () => {
      const ref = `${repo}#${number}`;
      const data = prResponse.safeParse(await github(['pr', 'view', String(number), '--repo', repo, '--json', prFields], ref));
      if (!data.success || !githubSourceMatches(data.data.url, repo, 'pull/' + number)) throw githubTargetFault(ref);
      const pr = data.data;
      pulls[`${repo}#${number}`] = {
        state: pr.state, url: pr.url, head: pr.headRefOid, reviewDecision: pr.reviewDecision,
        changesRequested: [...new Set(pr.reviews.filter(review => review.state === 'CHANGES_REQUESTED').map(review => review.id!))],
        failures: [...new Set(pr.statusCheckRollup
          .filter(check => failedChecks.has(check.conclusion ?? check.state ?? ''))
          .map(check => check.name ?? check.context ?? 'CI'))].sort(),
        mergedAt: pr.mergedAt, closedAt: pr.closedAt, updatedAt: pr.updatedAt,
      };
    }),
  ];
  let next = 0;
  const workers = Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (!combined.aborted && next < jobs.length) await jobs[next++]();
  });
  try {
    await Promise.all(workers);
    if (combined.aborted) throw new WatchFault('TIMEOUT');
  } catch (error) {
    stop.abort();
    await Promise.allSettled(workers);
    throw error;
  }
  // Preserve config order across differing network completion orders.
  return { schemaVersion: 1, checkedAt: now().toISOString(), lastAlertAt: null,
    releases: Object.fromEntries(config.releases.map(name => [name, releases[name]])),
    pulls: Object.fromEntries(config.pulls.map(({ repo, number }) => {
      const ref = `${repo}#${number}`;
      return [ref, pulls[ref]];
    })),
  };
}

export function compare(previous: Snapshot | null, current: Snapshot, locale: Locale = 'en') {
  if (!previous) return [];
  if (current.schemaVersion === 2) {
    const sample = (value: Snapshot) => ({
      releases: snapshotReleases(value), pulls: value.pulls,
      tags: value.tags ?? {}, branches: value.branches ?? {}, repoPulls: value.repoPulls ?? {},
    });
    return compareWatchEvents(sample(previous), sample(current)).map(event => {
      const alert = alertForEvent(event, locale);
      const importance = event.kind === 'ci_failed' || event.kind === 'changes_requested' ? 'urgent' as const : 'normal' as const;
      return { event, transitionId: current.checkedAt, alert: { ...alert, importance } };
    });
  }
  // Reuse the pilot's comparison and user-facing text. The current runner
  // always stores a releases map so a removed target cannot seed a later run.
  const releases = snapshotReleases(current);
  const alerts = evaluateAlerts({ releases: snapshotReleases(previous), pulls: previous.pulls },
    { releases, pulls: current.pulls }, locale);
  const oldPulls = lowerMap(Object.entries(previous.pulls));
  return alerts.map(alert => {
    const { repo, url, number, kind } = alert;
    let event: WatchEvent;
    let transitionId = current.checkedAt;
    if (kind === 'release') {
      event = { kind, object: { repo, url }, evidence: { tag: releases[repo]!.tag } };
    } else {
      const object = { repo, number: number!, url };
      const ref = `${repo}#${number}`;
      const pr = current.pulls[ref];
      const old = oldPulls.get(ref.toLowerCase())!;
      if (kind === 'merged') {
        event = { kind, object, evidence: { from: old.state, to: 'MERGED' } };
        transitionId = pr.mergedAt ?? transitionId;
      } else if (kind === 'closed') {
        event = { kind, object, evidence: { from: old.state, to: 'CLOSED' } };
        transitionId = pr.closedAt ?? transitionId;
      } else if (kind === 'changes_requested') {
        const reviewIds = pr.changesRequested.filter(id => !old.changesRequested.includes(id)).sort();
        event = { kind, object, evidence: { reviewIds } };
        transitionId = pr.updatedAt ?? transitionId;
      } else if (kind === 'ci_failed') {
        event = { kind, object, evidence: { head: pr.head, failures: pr.failures } };
      } else {
        throw new WatchFault('INTERNAL');
      }
    }
    const importance = kind === 'ci_failed' || kind === 'changes_requested' ? 'urgent' as const : 'normal' as const;
    return { event, transitionId, alert: { ...alert, importance } };
  });
}
