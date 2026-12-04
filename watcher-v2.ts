// Shared GitHub Watcher v2 collection and comparison. Keep this module free of plugin runtime dependencies.
export type RepoTarget = { repo: string };
export type BranchTarget = { repo: string; branch: string };
export type PullTarget = { repo: string; number: number };
export type WatchConfigV2 = {
  version: 2;
  releases: string[]; tags: string[]; branches: BranchTarget[]; pulls: PullTarget[]; repoPulls: string[];
};
export type PullState = {
  state: 'OPEN' | 'MERGED' | 'CLOSED'; url: string; headRefOid: string;
  reviewDecision: string;
  reviewIds: string[]; statusState: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'; failures: string[];
  head: string; changesRequested: string[];
};
export type TagState = { tag: string; url: string };
export type BranchState = { headOid: string; url: string; commits: { oid: string; subject: string }[] };
export type V2SnapshotMaps = {
  releases: Record<string, { tag: string; url: string } | null>;
  pulls: Record<string, PullState>;
  tags: Record<string, TagState[]>;
  branches: Record<string, BranchState>;
  repoPulls: Record<string, Record<string, PullState>>;
};
export type V2Event = {
  kind: 'tag' | 'branch_commits' | 'pr_opened' | 'merged' | 'closed' | 'changes_requested' | 'ci_failed';
  transitionId: string; evidence: Record<string, unknown>;
  object: { repo: string; url: string; number?: number; branch?: string };
};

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

const pullFields = `number state url headRefOid reviewDecision
      reviews(first: 100, states: [CHANGES_REQUESTED]) { nodes { id state } }
      statusCheckRollup { contexts(first: 100) { nodes {
        __typename ... on CheckRun { name conclusion status } ... on StatusContext { context state }
      } } }`;
export function v2GraphqlQuery(group: Group) {
  const lines = ['query {', `  repository(owner: ${JSON.stringify(group.repo.split('/')[0])}, name: ${JSON.stringify(group.repo.split('/')[1])}) {`];
  if (group.releases) lines.push('    latestRelease { tagName url }');
  if (group.tags) lines.push('    refs(refPrefix: "refs/tags/", first: 5, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name target { oid } } }');
  group.branches.forEach((branch, index) => lines.push(
    `    branch${index}: ref(qualifiedName: ${JSON.stringify('refs/heads/' + branch)}) { target { oid ... on Commit { history(first: 5) { nodes { oid messageHeadline } } } } }`));
  group.pulls.forEach((number, index) => lines.push(`    pull${index}: pullRequest(number: ${number}) {\n      ${pullFields}\n    }`));
  if (group.repoPulls) lines.push(`    pullRequests(first: 15, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {\n      ${pullFields}\n    } }`);
  lines.push('  }', '}');
  return lines.join('\n');
}

function status(node: any) {
  const contexts = node?.statusCheckRollup?.contexts?.nodes;
  if (!Array.isArray(contexts) || !contexts.length) return { statusState: 'NONE' as const, failures: [] };
  const failures = contexts.flatMap(entry => {
    const failed = entry?.__typename === 'CheckRun'
      ? ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'CANCELLED'].includes(entry.conclusion ?? entry.status)
      : entry?.__typename === 'StatusContext' && (entry.state === 'FAILURE' || entry.state === 'ERROR');
    return failed ? [sanitize(entry.name ?? entry.context, 120)] : [];
  });
  const success = contexts.every(entry => entry?.__typename === 'CheckRun'
    ? entry.conclusion === 'SUCCESS' || entry.conclusion === 'NEUTRAL' || entry.conclusion === 'SKIPPED'
    : entry?.__typename === 'StatusContext' && entry.state === 'SUCCESS');
  return { statusState: failures.length ? 'FAILURE' as const : success ? 'SUCCESS' as const : 'PENDING' as const,
    failures: failures.slice(0, 5) };
}
function decodePull(node: any, repo: string, target: string): PullState {
  if (!node || typeof node.number !== 'number' || typeof node.url !== 'string'
    || !urlMatches(node.url, repo, 'pull/' + node.number)) throw fail(target);
  if (!['OPEN', 'MERGED', 'CLOSED'].includes(node.state) || typeof node.headRefOid !== 'string') throw fail(target);
  const reviews = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : [];
  return {
    state: node.state, url: node.url, headRefOid: node.headRefOid.toLowerCase(),
    reviewDecision: node.reviewDecision ?? '',
    head: node.headRefOid.toLowerCase(), changesRequested: reviews.flatMap((review: any) => typeof review?.id === 'string' ? [review.id] : []),
    reviewIds: reviews.flatMap((review: any) => typeof review?.id === 'string' ? [review.id] : []),
    ...status(node),
  };
}
export function decodeV2Repository(group: Group, payload: any): V2SnapshotMaps {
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
    const values: Record<string, PullState> = {};
    for (const node of nodes) if (node) {
      const pull = decodePull(node, group.repo, `${group.repo}#${node?.number}`);
      values[String(node.number)] = pull;
    }
    repoPulls[group.repo] = values;
  }
  return { releases, pulls, tags, branches, repoPulls };
}
export async function collectV2(config: WatchConfigV2, runGh: (args: string[]) => Promise<string>): Promise<V2SnapshotMaps> {
  const result: V2SnapshotMaps = { releases: {}, pulls: {}, tags: {}, branches: {}, repoPulls: {} };
  const groups = groupV2Targets(config);
  for (let start = 0; start < groups.length; start += 4) {
    await Promise.all(groups.slice(start, start + 4).map(async group => {
      let payload: any;
      try {
        payload = JSON.parse(await runGh(['api', 'graphql', '-f', 'query=' + v2GraphqlQuery(group)]));
      } catch (error) {
        if (error instanceof WatchV2Error) throw error;
        throw fail(group.firstTarget);
      }
      const decoded = decodeV2Repository(group, payload);
      for (const key of ['releases', 'pulls', 'tags', 'branches', 'repoPulls'] as const) Object.assign(result[key], decoded[key]);
    }));
  }
  return result;
}

function transitionEvidence(before: PullState, after: PullState) {
  return { from: before.state, to: after.state };
}
function reviewEvidence(after: PullState) {
  return { reviewIds: after.reviewIds, head: after.headRefOid };
}
function ciEvidence(after: PullState) {
  return { head: after.headRefOid, failures: after.failures };
}
export function compareRepoPulls(current: V2SnapshotMaps, previous: V2SnapshotMaps, transitionId: string): V2Event[] {
  const events: V2Event[] = [];
  for (const [repo, pulls] of Object.entries(current.repoPulls)) {
    if (!Object.hasOwn(previous.repoPulls, repo)) continue;
    const oldPulls = previous.repoPulls[repo] ?? {};
    for (const [key, after] of Object.entries(pulls)) {
      const before = oldPulls[key];
      const object = { repo, number: Number(key), url: after.url };
      if (!before) {
        if (after.state === 'OPEN') events.push({ kind: 'pr_opened', transitionId,
          evidence: { head: after.headRefOid }, object });
        continue;
      }
      if (before.state !== after.state && after.state === 'MERGED') events.push({ kind: 'merged', transitionId, evidence: transitionEvidence(before, after), object });
      else if (before.state !== after.state && after.state === 'CLOSED') events.push({ kind: 'closed', transitionId, evidence: transitionEvidence(before, after), object });
      const newReviews = after.reviewIds.filter(id => !before.reviewIds.includes(id));
      if ((before.reviewDecision !== 'CHANGES_REQUESTED' && after.reviewDecision === 'CHANGES_REQUESTED') || newReviews.length)
        events.push({ kind: 'changes_requested', transitionId, evidence: { reviewIds: newReviews }, object });
      const newFailures = after.failures.filter(name => !before.failures.includes(name));
      if (after.statusState === 'FAILURE' && (before.headRefOid !== after.headRefOid || before.statusState !== 'FAILURE' || newFailures.length))
        events.push({ kind: 'ci_failed', transitionId, evidence: ciEvidence(after), object });
    }
  }
  return events;
}
export function compareV2Maps(current: V2SnapshotMaps, previous: V2SnapshotMaps, transitionId: string): V2Event[] {
  const events: V2Event[] = [];
  for (const [repo, tags] of Object.entries(current.tags)) {
    if (!Object.hasOwn(previous.tags, repo)) continue;
    const before = previous.tags[repo] ?? [];
    const known = new Set(before.map(entry => entry.tag));
    const alerted = new Set<string>();
    for (const entry of tags) if (!known.has(entry.tag) && !alerted.has(entry.tag)) {
      alerted.add(entry.tag);
      events.push({ kind: 'tag', transitionId, evidence: { tag: entry.tag }, object: { repo, url: entry.url } });
    }
  }
  for (const [key, branch] of Object.entries(current.branches)) {
    const before = previous.branches[key];
    if (!before || before.headOid === branch.headOid) continue;
    const at = key.lastIndexOf('@');
    const repo = key.slice(0, at), name = key.slice(at + 1);
    const index = branch.commits.findIndex(commit => commit.oid === before.headOid);
    const commits = (index >= 0 ? branch.commits.slice(0, index) : branch.commits).slice(0, 5);
    events.push({ kind: 'branch_commits', transitionId,
      evidence: { from: before.headOid, to: branch.headOid, count: commits.length, subjects: commits.map(commit => commit.subject).filter(Boolean).slice(0, 5) },
      object: { repo, branch: name, url: compareUrl(repo, before.headOid, branch.headOid) } });
  }
  return events.concat(compareRepoPulls(current, previous, transitionId));
}
