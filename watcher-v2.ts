// Shared GitHub Watcher v2 collection and comparison. Keep this module free of plugin runtime dependencies.
export type BranchTarget = { repo: string; branch: string };
export type PullTarget = { repo: string; number: number };
export type WatchConfigV2 = {
  version: 2;
  releases: string[]; tags: string[]; branches: BranchTarget[]; pulls: PullTarget[]; repoPulls: string[];
};
export type Pull = {
  state: 'OPEN' | 'MERGED' | 'CLOSED'; url: string; head: string; reviewDecision: string;
  changesRequested: string[]; failures: string[];
  mergedAt?: string | null; closedAt?: string | null; updatedAt?: string; createdAt?: string;
};
export type TagState = { tag: string; url: string };
export type BranchState = { headOid: string; url: string; commits: { oid: string; subject: string }[] };
export type V2SnapshotMaps = {
  releases: Record<string, { tag: string; url: string } | null>;
  pulls: Record<string, Pull>;
  tags: Record<string, TagState[]>;
  branches: Record<string, BranchState>;
  repoPulls: Record<string, Record<string, Pull>>;
};
type RepoObject = { repo: string; url: string };
type PullObject = RepoObject & { number: number };
type BranchObject = RepoObject & { branch: string };
export type V2Event =
  | { kind: 'tag'; evidence: { tag: string }; object: RepoObject }
  | { kind: 'branch_commits'; evidence: { from: string; to: string; count: number; subjects: string[] }; object: BranchObject }
  | { kind: 'pr_opened'; evidence: { head: string; createdAt?: string }; object: PullObject }
  | { kind: 'merged'; evidence: { from: Pull['state']; to: 'MERGED' }; object: PullObject }
  | { kind: 'closed'; evidence: { from: Pull['state']; to: 'CLOSED' }; object: PullObject }
  | { kind: 'changes_requested'; evidence: { reviewIds: string[] }; object: PullObject }
  | { kind: 'ci_failed'; evidence: { head: string; failures: string[] }; object: PullObject };

export class WatchV2Error extends Error {
  readonly code: 'GITHUB' | 'TIMEOUT';
  readonly target?: string;
  constructor(code: 'GITHUB' | 'TIMEOUT', message: string, target?: string) {
    super(message);
    this.code = code;
    this.target = target;
  }
}
const fail = (target: string) => new WatchV2Error('GITHUB', `Could not load GitHub data for ${target}.`, target);

function urlMatches(url: string, repo: string, prefix: string) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').slice(1);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' && !parsed.port && !parsed.username
      && !parsed.password && !parsed.search && !parsed.hash && parts.length >= 3
      && `${parts[0]}/${parts[1]}`.toLowerCase() === repo.toLowerCase()
      && decodeURIComponent(parts.slice(2).join('/')) === prefix && !/[\s\\]/u.test(url) && !/\p{Cc}/u.test(url);
  } catch { return false; }
}
const releaseUrl = (repo: string, tag: string) => `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
const branchUrl = (repo: string, branch: string) =>
  `https://github.com/${repo}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`;
const compareUrl = (repo: string, from: string, to: string) =>
  `https://github.com/${repo}/compare/${from.slice(0, 7)}...${to.slice(0, 7)}`;
const sanitize = (value: unknown, max = 180) => String(value ?? '').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

type Group = {
  repo: string; releases: boolean; tags: boolean; branches: string[]; pulls: number[]; repoPulls: boolean;
  firstTarget: string;
};
export function groupV2Targets(config: WatchConfigV2) {
  const groups = new Map<string, Group>();
  const group = (repo: string, target: string) => {
    const key = repo.toLowerCase();
    let value = groups.get(key);
    if (!value) {
      value = { repo, releases: false, tags: false, branches: [], pulls: [], repoPulls: false, firstTarget: target };
      groups.set(key, value);
    }
    return value;
  };
  for (const repo of config.releases) group(repo, repo).releases = true;
  for (const repo of config.tags) group(repo, repo).tags = true;
  for (const { repo, branch } of config.branches) {
    const value = group(repo, `${repo}@${branch}`);
    if (!value.branches.includes(branch)) value.branches.push(branch);
  }
  for (const { repo, number } of config.pulls) {
    const value = group(repo, `${repo}#${number}`);
    if (!value.pulls.includes(number)) value.pulls.push(number);
  }
  for (const repo of config.repoPulls) group(repo, repo).repoPulls = true;
  return [...groups.values()];
}

const pullFields = `number state url headRefOid reviewDecision createdAt mergedAt closedAt updatedAt
      reviews(last: 100, states: [CHANGES_REQUESTED]) { nodes { id state } }
      statusCheckRollup { contexts(first: 100) { nodes {
        __typename ... on CheckRun { name conclusion status } ... on StatusContext { context state }
      } } }`;
export function v2GraphqlQuery(group: Group) {
  const variables = ['$owner: String!', '$name: String!', ...group.branches.map((_branch, index) => `$branch${index}: String!`)];
  const lines = [`query(${variables.join(', ')}) {`, '  repository(owner: $owner, name: $name) {'];
  if (group.releases) lines.push('    latestRelease { tagName url }');
  if (group.tags) lines.push('    refs(refPrefix: "refs/tags/", first: 5, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name target { oid } } }');
  group.branches.forEach((_branch, index) => lines.push(
    `    branch${index}: ref(qualifiedName: $branch${index}) { target { oid ... on Commit { history(first: 5) { nodes { oid messageHeadline } } } } }`));
  group.pulls.forEach((number, index) => lines.push(`    pull${index}: pullRequest(number: ${number}) {\n      ${pullFields}\n    }`));
  if (group.repoPulls) lines.push(`    pullRequests(first: 15, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {\n      ${pullFields}\n    } }`);
  lines.push('  }', '}');
  return lines.join('\n');
}
function v2GraphqlArgs(group: Group) {
  const [owner, name] = group.repo.split('/');
  return [
    'api', 'graphql', '-f', 'query=' + v2GraphqlQuery(group), '-f', 'owner=' + owner, '-f', 'name=' + name,
    ...group.branches.flatMap((branch, index) => ['-f', `branch${index}=refs/heads/${branch}`]),
  ];
}

const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
function status(node: any) {
  const contexts = node?.statusCheckRollup?.contexts?.nodes;
  if (!Array.isArray(contexts) || !contexts.length) return { failures: [] };
  const failures = contexts.flatMap(entry => {
    const failed = entry?.__typename === 'CheckRun'
      ? failedChecks.has(entry.conclusion ?? entry.status)
      : entry?.__typename === 'StatusContext' && failedChecks.has(entry.state);
    return failed ? [sanitize(entry.name ?? entry.context, 120) || 'CI'] : [];
  });
  return { failures: [...new Set(failures)].sort().slice(0, 5) };
}
function decodePull(node: any, repo: string, target: string): Pull {
  if (!node || typeof node.number !== 'number' || typeof node.url !== 'string'
    || !urlMatches(node.url, repo, 'pull/' + node.number)) throw fail(target);
  if (!['OPEN', 'MERGED', 'CLOSED'].includes(node.state) || typeof node.headRefOid !== 'string'
    || typeof node.updatedAt !== 'string'
    || (node.mergedAt !== null && typeof node.mergedAt !== 'string')
    || (node.closedAt !== null && typeof node.closedAt !== 'string')
    || (node.state === 'MERGED' && node.mergedAt === null)
    || (node.state === 'CLOSED' && node.closedAt === null)) throw fail(target);
  const reviews = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : [];
  const reviewIds: string[] = reviews.flatMap((review: any): string[] => typeof review?.id === 'string' ? [review.id] : []);
  return {
    state: node.state, url: node.url, head: node.headRefOid.toLowerCase(),
    reviewDecision: node.reviewDecision ?? '',
    changesRequested: [...new Set(reviewIds)].sort(),
    ...status(node),
    mergedAt: node.mergedAt, closedAt: node.closedAt, updatedAt: node.updatedAt,
    ...(typeof node.createdAt === 'string' ? { createdAt: node.createdAt } : {}),
  };
}
function explicitPullErrorTarget(group: Group, errors: unknown[]) {
  for (const error of errors) {
    const path = Array.isArray((error as any)?.path) ? (error as any).path : [];
    for (const segment of path) {
      const match = typeof segment === 'string' ? /^pull(\d+)$/.exec(segment) : null;
      if (!match) continue;
      const number = group.pulls[Number(match[1])];
      if (number !== undefined) return `${group.repo}#${number}`;
    }
  }
  return null;
}
export function decodeV2Repository(group: Group, payload: any): V2SnapshotMaps {
  if (Array.isArray(payload?.errors) && payload.errors.length > 0)
    throw fail(explicitPullErrorTarget(group, payload.errors) ?? group.firstTarget);
  const repository = payload?.data?.repository;
  if (!repository) throw fail(group.firstTarget);
  const releases: V2SnapshotMaps['releases'] = {};
  const pulls: V2SnapshotMaps['pulls'] = {};
  const tags: V2SnapshotMaps['tags'] = {};
  const branches: V2SnapshotMaps['branches'] = {};
  const repoPulls: V2SnapshotMaps['repoPulls'] = {};
  if (group.releases) {
    const release = repository.latestRelease;
    if (release && (typeof release.tagName !== 'string' || typeof release.url !== 'string'
      || !urlMatches(release.url, group.repo, 'releases/tag/' + release.tagName))) throw fail(group.repo);
    releases[group.repo] = release ? { tag: release.tagName, url: release.url } : null;
  }
  if (group.tags) {
    const nodes = repository.refs?.nodes;
    if (!Array.isArray(nodes)) throw fail(group.repo);
    tags[group.repo] = nodes.flatMap(node => {
      if (node === null) return [];
      if (typeof node?.name !== 'string' || !node.name) throw fail(group.repo);
      const url = releaseUrl(group.repo, node.name);
      return urlMatches(url, group.repo, 'releases/tag/' + node.name) ? [{ tag: node.name, url }] : [];
    }).slice(0, 5);
  }
  group.branches.forEach((branch, index) => {
    const target = repository[`branch${index}`]?.target;
    if (!target || typeof target.oid !== 'string' || !/^[0-9a-f]{40}$/i.test(target.oid)) throw fail(`${group.repo}@${branch}`);
    const nodes = Array.isArray(target.history?.nodes) ? target.history.nodes : [];
    branches[`${group.repo}@${branch}`] = {
      headOid: target.oid.toLowerCase(), url: branchUrl(group.repo, branch),
      commits: nodes.flatMap((node: any) => typeof node?.oid === 'string'
        ? [{ oid: node.oid.toLowerCase(), subject: sanitize(node.messageHeadline) }] : []).slice(0, 5),
    };
  });
  group.pulls.forEach((number, index) => {
    const key = `${group.repo}#${number}`;
    pulls[key] = decodePull(repository[`pull${index}`], group.repo, key);
  });
  if (group.repoPulls) {
    const nodes = repository.pullRequests?.nodes;
    if (!Array.isArray(nodes)) throw fail(group.repo);
    const values: Record<string, Pull> = {};
    for (const node of nodes) if (node) {
      const pull = decodePull(node, group.repo, `${group.repo}#${node?.number}`);
      values[String(node.number)] = pull;
    }
    repoPulls[group.repo] = values;
  }
  return { releases, pulls, tags, branches, repoPulls };
}
export async function collectV2(config: WatchConfigV2, runGh: (args: string[], signal?: AbortSignal) => Promise<string>,
  signal?: AbortSignal): Promise<V2SnapshotMaps> {
  const result: V2SnapshotMaps = { releases: {}, pulls: {}, tags: {}, branches: {}, repoPulls: {} };
  const groups = groupV2Targets(config);
  const stop = new AbortController();
  const combined = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  const running: Promise<void>[] = [];
  try {
    for (let start = 0; start < groups.length; start += 4) {
      const batch = groups.slice(start, start + 4).map(async group => {
        combined.throwIfAborted();
        let payload: any;
        try {
          payload = JSON.parse(await runGh(v2GraphqlArgs(group), combined));
        } catch (error) {
          if (error instanceof WatchV2Error) throw error;
          const stdout = (error as { stdout?: unknown })?.stdout;
          if (typeof stdout === 'string') {
            try {
              const parsed: unknown = JSON.parse(stdout);
              const errors = (parsed as { errors?: unknown })?.errors;
              if (Array.isArray(errors)) throw fail(explicitPullErrorTarget(group, errors) ?? group.firstTarget);
            } catch (parseError) {
              if (parseError instanceof WatchV2Error) throw parseError;
            }
          }
          throw fail(group.firstTarget);
        }
        const decoded = decodeV2Repository(group, payload);
        for (const key of ['releases', 'pulls', 'tags', 'branches', 'repoPulls'] as const) Object.assign(result[key], decoded[key]);
      });
      running.push(...batch);
      await Promise.all(batch);
    }
    return result;
  } catch (error) {
    stop.abort();
    await Promise.allSettled(running);
    throw error;
  }
}

function transitionEvidence<T extends 'MERGED' | 'CLOSED'>(before: Pull, to: T) {
  return { from: before.state, to };
}
const sortedUnique = (values: string[]) => [...new Set(values)].sort();
const byLowercaseKey = <T>(entries: [string, T][]) => new Map(entries.map(([key, value]) => [key.toLowerCase(), value]));
function branchLookupKey(key: string) {
  const at = key.lastIndexOf('@');
  return at < 0 ? key.toLowerCase() : key.slice(0, at).toLowerCase() + key.slice(at);
}
export function compareRepoPulls(current: V2SnapshotMaps, previous: V2SnapshotMaps, previousCheckedAt?: string): V2Event[] {
  const events: V2Event[] = [];
  const previousRepos = byLowercaseKey(Object.entries(previous.repoPulls));
  for (const [repo, pulls] of Object.entries(current.repoPulls)) {
    const oldPulls = previousRepos.get(repo.toLowerCase());
    if (!oldPulls) continue;
    for (const [key, after] of Object.entries(pulls)) {
      const before = oldPulls[key];
      const object = { repo, number: Number(key), url: after.url };
      if (!before) {
        if (after.state === 'OPEN' && after.createdAt && previousCheckedAt
          && Date.parse(after.createdAt) >= Math.floor(Date.parse(previousCheckedAt) / 1000) * 1000) {
          events.push({ kind: 'pr_opened', evidence: { head: after.head, ...(after.createdAt ? { createdAt: after.createdAt } : {}) }, object });
          const reviewIds = sortedUnique(after.changesRequested);
          if (reviewIds.length || after.reviewDecision === 'CHANGES_REQUESTED')
            events.push({ kind: 'changes_requested', evidence: { reviewIds }, object });
          const failures = sortedUnique(after.failures);
          if (failures.length)
            events.push({ kind: 'ci_failed', evidence: { head: after.head, failures }, object });
        }
        continue;
      }
      if (before.state !== after.state && after.state === 'MERGED')
        events.push({ kind: 'merged', evidence: transitionEvidence(before, 'MERGED'), object });
      if (before.state !== after.state && after.state === 'CLOSED')
        events.push({ kind: 'closed', evidence: transitionEvidence(before, 'CLOSED'), object });
      if (after.state !== 'OPEN') continue;
      const beforeReviews = sortedUnique(before.changesRequested);
      const reviewIds = sortedUnique(after.changesRequested).filter(id => !beforeReviews.includes(id));
      if (reviewIds.length || (before.reviewDecision !== 'CHANGES_REQUESTED' && after.reviewDecision === 'CHANGES_REQUESTED'))
        events.push({ kind: 'changes_requested', evidence: { reviewIds }, object });
      const beforeFailures = sortedUnique(before.failures);
      const failures = sortedUnique(after.failures);
      if (failures.length && (before.head !== after.head || failures.some(name => !beforeFailures.includes(name))))
        events.push({ kind: 'ci_failed', evidence: { head: after.head, failures }, object });
    }
  }
  return events;
}
export function compareV2Maps(current: V2SnapshotMaps, previous: V2SnapshotMaps, previousCheckedAt?: string): V2Event[] {
  const events: V2Event[] = [];
  const previousTags = byLowercaseKey(Object.entries(previous.tags));
  for (const [repo, tags] of Object.entries(current.tags)) {
    const before = previousTags.get(repo.toLowerCase());
    if (!before) continue;
    const known = new Set(before.map(entry => entry.tag));
    const alerted = new Set<string>();
    for (const entry of tags) if (!known.has(entry.tag) && !alerted.has(entry.tag)) {
      alerted.add(entry.tag);
      events.push({ kind: 'tag', evidence: { tag: entry.tag }, object: { repo, url: entry.url } });
    }
  }
  const previousBranches = new Map(Object.entries(previous.branches).map(([key, value]) => [branchLookupKey(key), value]));
  for (const [key, branch] of Object.entries(current.branches)) {
    const before = previousBranches.get(branchLookupKey(key));
    if (!before || before.headOid === branch.headOid) continue;
    const at = key.lastIndexOf('@');
    const repo = key.slice(0, at), name = key.slice(at + 1);
    const index = branch.commits.findIndex(commit => commit.oid === before.headOid);
    const commits = (index >= 0 ? branch.commits.slice(0, index) : branch.commits).slice(0, 5);
    events.push({ kind: 'branch_commits',
      evidence: { from: before.headOid, to: branch.headOid, count: commits.length, subjects: commits.map(commit => commit.subject).filter(Boolean).slice(0, 5) },
      object: { repo, branch: name, url: compareUrl(repo, before.headOid, branch.headOid) } });
  }
  return events.concat(compareRepoPulls(current, previous, previousCheckedAt));
}
