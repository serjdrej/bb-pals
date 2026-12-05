import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { writeInboxItem } from '../inbox-service.ts';
import { alertForEvent, compareWatchEvents } from '../watch-evaluator.ts';
import { collect as collectWatch, compare as compareWatch, parseConfig as parseWatchConfig, parseSnapshot as parseEngineSnapshot } from '../watcher-engine.ts';
import { compareV2Maps, collectV2 } from '../watcher-v2.ts';
import { watchInboxEvent } from '../watch-evaluator.ts';
import { dryReport, watchAlert, watchConfig, watchTargetCount } from '../rpc.ts';
import { architectToolNames } from '../work-roles.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

async function rootHarness(t) {
  const root = makeThread('thr_assistant');
  const h = harness(t, { rows: [root], metadata: new Map([[root.id, { assistantId }]]), legacy: true });
  await h.call('list');
  const ctx = { threadId: root.id, projectId: root.projectId, signal: new AbortController().signal };
  const invoke = async (name, input) => {
    const output = await h.invoke(name, input, ctx);
    return typeof output === 'string' ? { ok: true, data: JSON.parse(output) } : JSON.parse(output.content[0].text);
  };
  return { ...h, ctx, invoke };
}

test('state memory tool is idempotent, quota-bound, non-clobbering and lower priority than user notes', async t => {
  const h = await rootHarness(t);
  const input = { key: 'state/cursor', title: 'Cursor', body: 'Current position' };
  const first = await h.invoke('bb_pals_memory_upsert_state', input);
  assert.deepEqual([first.data.changed, first.data.revision], [true, 0]);
  const repeat = await h.invoke('bb_pals_memory_upsert_state', input);
  assert.deepEqual([repeat.data.changed, repeat.data.revision, repeat.data.blockId], [false, 0, first.data.blockId]);
  for (const key of ['state/a', 'state/b', 'state/c'])
    assert.equal((await h.invoke('bb_pals_memory_upsert_state', { key, title: key, body: 'x' })).ok, true);
  const fifth = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/d', title: 'd', body: 'x' });
  assert.equal(fifth.code, 'LIMIT_REACHED');
  const tooMuch = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/cursor', title: 'Cursor', body: 'x'.repeat(598) });
  assert.equal(tooMuch.code, 'LIMIT_REACHED');
  await h.call('memoryPut', { assistantId, key: 'state/user', title: 'User', body: 'Owned', pinned: false, active: true });
  const conflict = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/user', title: 'State', body: 'No clobber' });
  assert.equal(conflict.code, 'CONFLICT');
  const view = await h.call('memoryList', { assistantId });
  assert.equal(view.data.blocks.find(block => block.key === 'state/user').source, 'user');
  assert.ok(view.data.includedIds.indexOf(view.data.blocks.find(block => block.key === 'state/user').id)
    < view.data.includedIds.indexOf(first.data.blockId));
});

test('self status and inbox list are read-only and do not consume the write rate limit', async t => {
  const h = await rootHarness(t);
  await h.invoke('bb_pals_inbox_upsert', { key: 'one', title: 'One', evidence: 'Evidence' });
  for (let i = 0; i < 35; i++) {
    const status = await h.invoke('bb_pals_self_status', {});
    assert.equal(status.ok, true);
    assert.equal(status.data.assistantId, assistantId);
    assert.equal(status.data.memory.stateMaxBlocks, 4);
    const inbox = await h.invoke('bb_pals_inbox_list', { status: 'open', limit: 10 });
    assert.equal(inbox.data.totalOpenCount, 1);
    assert.equal(inbox.data.items[0].title, 'One');
  }
  const write = await h.invoke('bb_pals_memory_suggest', { key: 'after-reads', title: 'After', body: 'Reads did not count' });
  assert.equal(write.ok ?? true, true);
  assert.ok(write.data.blockId);
});

test('work result tool returns owned structured data and rejects another Pal', async t => {
  const h = await rootHarness(t);
  const other = 'asst_00000000-0000-4000-8000-000000000002';
  await h.call('save', { ...profileInput, id: other });
  const item = writeInboxItem(h.db, { key: 'result', assistantId, source: 'work', kind: 'work_result',
    title: 'Result', evidence: 'Done', workThreadId: 'thr_work', workOutcome: 'done' }, 100).item;
  h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,thread_id,
    created_at,updated_at,observe_state,result_item_id) VALUES ('req',?,'work-thread','proj_test','hash','linked','thr_work',1,2,'reported',?)`)
    .run(assistantId, item.id);
  h.db.prepare(`INSERT INTO assistant_work_reports(id,request_id,seq,status,summary,artifacts_json,followups_json,memory_json,payload_hash,created_at)
    VALUES ('report','req',1,'done','Summary','[]','[]','[]','hash',3)`).run();
  const result = await h.invoke('bb_pals_work_result_get', { itemId: item.id });
  assert.equal(result.ok, true);
  assert.deepEqual([result.data.itemId, result.data.workThreadId, result.data.status, result.data.latestReport.summary],
    [item.id, 'thr_work', 'reported', 'Summary']);
  const foreign = writeInboxItem(h.db, { key: 'foreign', assistantId: other, source: 'work', kind: 'work_result',
    title: 'Foreign', evidence: 'Done', workThreadId: 'thr_foreign', workOutcome: 'done' }, 100).item;
  assert.equal((await h.invoke('bb_pals_work_result_get', { itemId: foreign.id })).code, 'NOT_FOUND');
});

const repo = 'owner/repo';
const oid = value => value.repeat(40).slice(0, 40);
const pullNode = (number, state = 'OPEN', patch = {}) => ({ number, state, url: `https://github.com/${repo}/pull/${number}`,
  headRefOid: oid('a'), reviewDecision: null, reviews: { nodes: [] },
  statusCheckRollup: { contexts: { nodes: [] } }, mergedAt: null, closedAt: null,
  updatedAt: '2025-01-01T00:00:00.000Z', createdAt: '2024-12-31T00:00:00.000Z', ...patch });
const pullState = (number, patch = {}) => ({ state: 'OPEN', url: `https://github.com/${repo}/pull/${number}`,
  head: oid('a'), reviewDecision: '', changesRequested: [], failures: [], mergedAt: null, closedAt: null,
  updatedAt: '2025-01-01T00:00:00.000Z', createdAt: '2024-12-31T00:00:00.000Z', ...patch });
function payload({ release = null, tags = [], head = oid('b'), commits = [], pulls = [] } = {}) {
  return { data: { repository: {
    latestRelease: release, refs: { nodes: tags.map(name => ({ name, target: { oid: oid('c') } })) },
    branch0: { target: { oid: head, history: { nodes: commits.map(commit => ({ oid: commit, messageHeadline: 'commit ' + commit[0] })) } } },
    pullRequests: { nodes: pulls },
  } } };
}
const v2Config = { version: 2, releases: [repo], tags: [repo], branches: [{ repo, branch: 'main' }], pulls: [], repoPulls: [repo] };

test('watcher v2 batches a repo in one GraphQL query and tolerates empty GitHub collections', async () => {
  assert.deepEqual(parseWatchConfig(JSON.stringify(v2Config)), v2Config);
  const calls = [];
  const maps = await collectV2(v2Config, async args => {
    calls.push(args);
    return JSON.stringify(payload());
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['api', 'graphql']);
  assert.equal((calls[0].join('\n').match(/repository\(/g) ?? []).length, 1);
  const query = calls[0][3].slice('query='.length);
  assert.match(query, /query\(\$owner: String!, \$name: String!, \$branch0: String!\)/);
  assert.match(query, /repository\(owner: \$owner, name: \$name\)/);
  assert.match(query, /reviews\(last: 100, states: \[CHANGES_REQUESTED\]\)/);
  assert.equal(query.includes('refs/heads/main'), false);
  assert.ok(calls[0].includes('owner=owner'));
  assert.ok(calls[0].includes('name=repo'));
  assert.ok(calls[0].includes('branch0=refs/heads/main'));
  assert.deepEqual([maps.releases[repo], maps.tags[repo], Object.keys(maps.repoPulls[repo])], [null, [], []]);
});

test('watcher v2 snapshots parse and produce tag, branch and repository PR alerts after baseline', () => {
  const headOld = oid('1'), headNew = oid('2');
  const previous = { schemaVersion: 2, checkedAt: '2025-01-01T00:00:00.000Z', lastAlertAt: null,
    releases: {}, pulls: {}, tags: { [repo]: [{ tag: 'v1', url: `https://github.com/${repo}/releases/tag/v1` }] },
    branches: { [`${repo}@main`]: { headOid: headOld, url: `https://github.com/${repo}/tree/main`, commits: [] } },
    repoPulls: { [repo]: {} } };
  const current = { ...previous, checkedAt: '2025-01-02T00:00:00.000Z',
    tags: { [repo]: [...previous.tags[repo], { tag: 'v2', url: `https://github.com/${repo}/releases/tag/v2` }] },
    branches: { [`${repo}@main`]: { headOid: headNew, url: `https://github.com/${repo}/tree/main`,
      commits: [{ oid: headNew, subject: 'new work' }] } },
    repoPulls: { [repo]: { 7: pullState(7, { head: oid('3'), createdAt: '2025-01-01T12:00:00.000Z' }) } } };
  assert.deepEqual(parseEngineSnapshot(JSON.stringify(previous)).schemaVersion, 2);
  assert.deepEqual(compareV2Maps(previous, previous, previous.checkedAt), []);
  assert.deepEqual(compareV2Maps(current, previous, previous.checkedAt).map(event => event.kind).sort(),
    ['branch_commits', 'pr_opened', 'tag']);
});


test('watchConfig v2 validates target limits, uniqueness and branch safety without breaking v1', () => {
  assert.equal(watchConfig.safeParse({ version: 1, releases: ['o/r'], pulls: [] }).success, true);
  assert.equal(watchConfig.safeParse(v2Config).success, true);
  for (const config of [
    { ...v2Config, releases: [], tags: [], branches: [], pulls: [], repoPulls: [] },
    { ...v2Config, tags: ['o/r', 'O/R'] },
    { ...v2Config, branches: [{ repo, branch: 'main' }, { repo: 'Owner/Repo', branch: 'main' }] },
    { ...v2Config, branches: [{ repo, branch: 'bad..branch' }] },
    { ...v2Config, branches: [{ repo, branch: '-bad' }] },
    { ...v2Config, branches: [{ repo, branch: 'bad branch' }] },
    { ...v2Config, pulls: Array.from({ length: 31 }, (_, number) => ({ repo, number: number + 1 })), releases: [], tags: [], branches: [], repoPulls: [] },
  ]) assert.equal(watchConfig.safeParse(config).success, false, JSON.stringify(config));
});

test('watcher v2 repoPull transitions are emitted once and explicit overlap is deduplicated', () => {
  const head = oid('3');
  const pull = pullState(7, { head });
  const base = { schemaVersion: 2, checkedAt: '2025-01-01T00:00:00.000Z', lastAlertAt: null,
    releases: {}, pulls: {}, tags: {}, branches: {}, repoPulls: { [repo]: { 7: pull } } };
  const current = { ...base, checkedAt: '2025-01-02T00:00:00.000Z',
    pulls: { [`${repo}#7`]: { ...pull, state: 'MERGED' } },
    repoPulls: { [repo]: { 7: { ...pull, state: 'MERGED' } } } };
  const events = compareWatchEvents(base, current);
  assert.deepEqual(events.map(event => event.kind), ['merged']);
  assert.deepEqual(Object.keys(events[0]).sort(), ['evidence', 'kind', 'object']);
  assert.deepEqual(compareWatchEvents(current, current), []);
});

test('state memory quota counts the incoming body before insert', async t => {
  const h = await rootHarness(t);
  const first = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/a', title: 'A', body: 'x'.repeat(400) });
  assert.equal(first.ok, true);
  assert.equal(first.data.stateUsedChars, 400);
  const tooMuch = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/b', title: 'B', body: 'x'.repeat(250) });
  assert.equal(tooMuch.code, 'LIMIT_REACHED');
  const second = await h.invoke('bb_pals_memory_upsert_state', { key: 'state/b', title: 'B', body: 'x'.repeat(200) });
  assert.equal(second.ok, true);
  assert.equal(second.data.stateUsedChars, 600);
});

test('all watch alert kinds satisfy strict RPC schemas including branch identity', () => {
  const from = oid('1'), to = oid('2'), head = oid('3');
  const pull = { repo, number: 7, url: `https://github.com/${repo}/pull/7` };
  const events = [
    { kind: 'release', object: { repo, url: `https://github.com/${repo}/releases/tag/v1` }, evidence: { tag: 'v1' } },
    { kind: 'tag', object: { repo, url: `https://github.com/${repo}/releases/tag/v2` }, evidence: { tag: 'v2' } },
    { kind: 'branch_commits', object: { repo, branch: 'main', url: `https://github.com/${repo}/compare/${from.slice(0, 7)}...${to.slice(0, 7)}` },
      evidence: { from, to, count: 1, subjects: ['new work'] } },
    { kind: 'pr_opened', object: pull, evidence: { head } },
    { kind: 'merged', object: pull, evidence: { from: 'OPEN', to: 'MERGED' } },
    { kind: 'closed', object: pull, evidence: { from: 'OPEN', to: 'CLOSED' } },
    { kind: 'changes_requested', object: pull, evidence: { reviewIds: ['R1'] } },
    { kind: 'ci_failed', object: pull, evidence: { head, failures: ['CI'] } },
  ];
  for (const event of events) {
    const alert = alertForEvent(event, 'en');
    assert.equal(watchAlert.safeParse(alert).success, true, `${event.kind}: ${JSON.stringify(alert)}`);
    const report = { version: 1, mode: 'dry-run', ok: true, checkedAt: '2025-01-02T00:00:00.000Z',
      baseline: 'missing', previousCheckedAt: null, targets: { releases: 0, pulls: 0 }, alerts: [alert], wouldNotify: true };
    assert.equal(dryReport.safeParse(report).success, true, `${event.kind}: ${JSON.stringify(report)}`);
  }
});

test('watcher v2 full collect-parse-compare-inbox pipeline emits each repo PR transition once', async () => {
  const config = { version: 2, releases: [], tags: [], branches: [], pulls: [], repoPulls: [repo] };
  const h7 = oid('7'), h8 = oid('8'), h9 = oid('9'), h10 = oid('a'), h11 = oid('b');
  const open = (number, head, patch = {}) => pullNode(number, 'OPEN', { headRefOid: head, ...patch });
  const changedReviews = { nodes: [
    { id: 'R2', state: 'CHANGES_REQUESTED' }, { id: 'R1', state: 'CHANGES_REQUESTED' }, { id: 'R2', state: 'CHANGES_REQUESTED' },
  ] };
  const failedChecks = { contexts: { nodes: [
    { __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE', status: 'COMPLETED' },
    { __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE', status: 'COMPLETED' },
    { __typename: 'CheckRun', name: '', conclusion: 'FAILURE', status: 'COMPLETED' },
    { __typename: 'CheckRun', name: 'cancelled', conclusion: 'CANCELLED', status: 'COMPLETED' },
    { __typename: 'CheckRun', name: 'stale', conclusion: 'STALE', status: 'COMPLETED' },
    { __typename: 'StatusContext', context: 'lint', state: 'ERROR' },
  ] } };
  const firstPayload = payload({ pulls: [open(8, h8), open(9, h9), open(10, h10), open(11, h11)] });
  const secondPayload = payload({ pulls: [
    open(7, h7, { createdAt: '2025-01-01T12:00:00.000Z' }), open(8, h8),
    open(9, h9, { reviewDecision: 'CHANGES_REQUESTED', reviews: changedReviews }),
    open(10, h10, { statusCheckRollup: failedChecks }),
    pullNode(11, 'MERGED', { headRefOid: h11, mergedAt: '2025-01-02T00:00:00.000Z',
      reviewDecision: 'CHANGES_REQUESTED', reviews: changedReviews, statusCheckRollup: failedChecks }),
  ] });
  const responses = [firstPayload, secondPayload];
  const runGh = async () => JSON.stringify(responses.shift());
  const first = await collectWatch(config, runGh, { now: () => new Date('2025-01-01T00:00:00Z') });
  const second = await collectWatch(config, runGh, { now: () => new Date('2025-01-02T00:00:00Z') });
  const previous = parseEngineSnapshot(JSON.stringify(first));
  const current = parseEngineSnapshot(JSON.stringify(second));
  assert.deepEqual(current.repoPulls[repo]['9'].changesRequested, ['R1', 'R2']);
  assert.deepEqual(current.repoPulls[repo]['10'].failures, ['CI', 'build', 'lint']);

  const events = compareWatch(previous, current);
  assert.deepEqual(events.map(({ event }) => event.kind).sort(), ['changes_requested', 'ci_failed', 'merged', 'pr_opened']);
  assert.deepEqual(events.filter(({ event }) => event.object.number === 8), []);
  assert.deepEqual(events.filter(({ event }) => event.object.number === 11).map(({ event }) => event.kind), ['merged']);
  assert.equal(events.find(({ event }) => event.kind === 'pr_opened').event.evidence.head, h7);
  const inbox = events.map(({ event, transitionId }) => watchInboxEvent(event, transitionId));
  assert.equal(new Set(inbox.map(item => item.key)).size, inbox.length);
  const report = { version: 1, mode: 'dry-run', ok: true, checkedAt: '2025-01-02T00:00:00.000Z',
    baseline: 'existing', previousCheckedAt: first.checkedAt,
    targets: { releases: 0, tags: 0, branches: 0, pulls: 0, repoPulls: 1 },
    alerts: events.map(({ alert: { importance, ...alert } }) => alert), wouldNotify: true };
  assert.equal(dryReport.safeParse(report).success, true, JSON.stringify(report));
});

test('watcher v2 compares repository keys case-insensitively and branch inbox identity includes the branch', () => {
  const upper = 'OWNER/REPO', from = oid('1'), to = oid('2');
  const open = pullState(7, { head: oid('3') });
  const previous = { releases: {}, pulls: {}, tags: { [upper]: [] },
    branches: { [`${upper}@main`]: { headOid: from, url: `https://github.com/${repo}/tree/main`, commits: [] } },
    repoPulls: { [upper]: { 7: open } } };
  const current = { releases: {}, pulls: {}, tags: { [repo]: [{ tag: 'v1', url: `https://github.com/${repo}/releases/tag/v1` }] },
    branches: { [`${repo}@main`]: { headOid: to, url: `https://github.com/${repo}/tree/main`, commits: [{ oid: to, subject: 'new work' }] } },
    repoPulls: { [repo]: { 7: { ...open, state: 'MERGED' } } } };
  assert.deepEqual(compareV2Maps(current, previous, 't').map(event => event.kind).sort(), ['branch_commits', 'merged', 'tag']);

  const branchEvent = branch => ({ kind: 'branch_commits',
    object: { repo, branch, url: `https://github.com/${repo}/compare/${from.slice(0, 7)}...${to.slice(0, 7)}` },
    evidence: { from, to, count: 1, subjects: ['new work'] } });
  const main = watchInboxEvent(branchEvent('main'), 't');
  const feature = watchInboxEvent(branchEvent('feature'), 't');
  assert.notEqual(main.key, feature.key);
  assert.ok(main.title.includes(`${repo}@main`));
  assert.ok(feature.title.includes(`${repo}@feature`));
});



test('collect maps a missing v2 branch to a target-scoped GitHub error', async () => {
  const config = { version: 2, releases: [], tags: [], branches: [{ repo, branch: 'missing' }], pulls: [], repoPulls: [] };
  await assert.rejects(collectWatch(config, async () => JSON.stringify({ data: { repository: {} } }),
    { now: () => new Date('2025-01-02T00:00:00Z') }), error => {
    assert.equal(error.code, 'GITHUB');
    assert.equal(error.params?.target, `${repo}@missing`);
    assert.match(error.message, /owner\/repo@missing/);
    return true;
  });
});

test('watcher v2 rejects partial GraphQL errors and names an explicit missing pull target', async () => {
  const config = { version: 2, releases: [], tags: [], branches: [], pulls: [{ repo, number: 7 }], repoPulls: [] };
  const partial = { errors: [{ message: 'not found', path: ['repository', 'pull0'] }], data: { repository: { pull0: null } } };
  await assert.rejects(collectV2(config, async () => JSON.stringify(partial)), error => {
    assert.equal(error.code, 'GITHUB');
    assert.equal(error.target, `${repo}#7`);
    return true;
  });
});

test('watchConfig v2 branch uniqueness is case-sensitive and target count includes every v2 array', () => {
  const config = { ...v2Config, branches: [{ repo, branch: 'main' }, { repo, branch: 'Main' }] };
  assert.equal(watchConfig.safeParse(config).success, true);
  assert.deepEqual(parseWatchConfig(JSON.stringify(config)).branches, config.branches);
  assert.equal(watchTargetCount({ version: 2, releases: [repo], tags: [repo], branches: [{ repo, branch: 'main' }],
    pulls: [{ repo, number: 7 }], repoPulls: [repo] }), 5);
});

test('watcher v2 recovers exact pull targets from gh partial errors written to stdout', async () => {
  const config = { version: 2, releases: [repo], tags: [], branches: [], pulls: [{ repo, number: 7 }], repoPulls: [] };
  const partial = { errors: [{ message: 'not found', path: ['repository', 'pull0'] }],
    data: { repository: { latestRelease: { tagName: 'v1', url: `https://github.com/${repo}/releases/tag/v1` }, pull0: null } } };
  const failure = Object.assign(new Error('gh exited'), { stdout: JSON.stringify(partial) });
  await assert.rejects(collectV2(config, async () => { throw failure; }), error => {
    assert.equal(error.code, 'GITHUB');
    assert.equal(error.target, `${repo}#7`);
    return true;
  });
});

function automationFixtureReplies() {
  const records = new Map();
  let sequence = 0;
  const read = ({ automationId }) => {
    const value = records.get(automationId);
    if (!value) throw Object.assign(new Error('missing'), { status: 404 });
    return value;
  };
  const withoutResolved = value => {
    if (value.execution.mode !== 'script') return value;
    const { resolvedWorkingDirectory, ...execution } = value.execution;
    return { ...value, execution };
  };
  const external = input => {
    const { execution } = input;
    return { id: 'auto_' + ++sequence, projectId: input.projectId, name: input.name,
      enabled: input.enabled ?? true, trigger: input.trigger, createdByThreadId: null, origin: input.origin ?? 'human',
      execution: execution.mode === 'script'
        ? { ...execution, timeoutMs: execution.timeoutMs ?? 120000, workingDirectory: execution.workingDirectory ?? { type: 'automation-storage' },
            resolvedWorkingDirectory: '/storage', scriptFile: 'script.sh', storedScriptPath: '/storage/script.sh' }
        : execution,
      nextRunAt: 1000, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
      lastError: null, createdAt: 100, updatedAt: 100 };
  };
  return {
    'automations/automations_create': async ({ input }) => {
      const value = external(input);
      records.set(value.id, value);
      return value;
    },
    'automations/automations_get': async ({ input }) => read(input),
    'automations/automations_list': async ({ input }) => [...records.values()].filter(value => value.projectId === input.projectId).map(withoutResolved),
    'automations/automations_update': async ({ input }) => {
      const value = read(input);
      if (input.name) value.name = input.name;
      if (input.trigger) value.trigger = input.trigger;
      return value;
    },
    'automations/automations_pause': async ({ input }) => { const value = read(input); value.enabled = false; return withoutResolved(value); },
    'automations/automations_resume': async ({ input }) => { const value = read(input); value.enabled = true; return withoutResolved(value); },
  };
}

function unwrapRpc(response) {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.data;
}

test('routine update prunes removed v2 tags, branches and repository pulls from the watcher snapshot', async t => {
  const h = harness(t, {
    sdk: { projects: { list: async () => [{ id: 'proj_test', kind: 'standard', name: 'Project' }] } },
    rpcReplies: automationFixtureReplies(),
  });
  await h.call('save', profileInput);
  const config = { version: 2, releases: [repo, 'owner/old-release'], tags: [repo, 'owner/old-tags'],
    branches: [{ repo, branch: 'main' }, { repo: 'owner/old-branch', branch: 'dev' }],
    pulls: [{ repo, number: 7 }], repoPulls: [repo, 'owner/old-repo-pulls'] };
  const spec = { kind: 'watcher', name: 'V2 watch', projectId: 'proj_test',
    trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }, enabled: false, watchConfig: config };
  const created = unwrapRpc(await h.call('routineCreate', { assistantId, requestId: randomUUID(), spec }));
  const branch = key => ({ headOid: oid('a'), url: `https://github.com/${key.replace('@', '/tree/')}`, commits: [] });
  const pullKey = `${repo}#7`;
  h.db.prepare('UPDATE assistant_watcher_state SET snapshot_json=?,snapshot_revision=1 WHERE routine_id=?')
    .run(JSON.stringify({ schemaVersion: 2, checkedAt: '2025-01-01T00:00:00.000Z', lastAlertAt: null,
      releases: { [repo]: null, 'owner/old-release': null },
      pulls: { [pullKey]: pullState(7), 'owner/old-release#8': pullState(8, { url: 'https://github.com/owner/old-release/pull/8' }) },
      tags: { [repo]: [], 'owner/old-tags': [] },
      branches: { [`${repo}@main`]: branch(`${repo}@main`), 'owner/old-branch@dev': branch('owner/old-branch@dev') },
      repoPulls: { [repo]: {}, 'owner/old-repo-pulls': {} } }), created.routineId);
  const reduced = { ...config, releases: [repo], tags: [repo], branches: [{ repo, branch: 'main' }], repoPulls: [repo] };
  const updated = unwrapRpc(await h.call('routineUpdate', { assistantId, routineId: created.routineId,
    expectedRevision: created.revision, requestId: randomUUID(), patch: { watchConfig: reduced } }));
  assert.equal(updated.revision, created.revision + 1);
  const row = h.db.prepare('SELECT snapshot_json,snapshot_revision FROM assistant_watcher_state WHERE routine_id=?').get(created.routineId);
  const snapshot = JSON.parse(row.snapshot_json);
  assert.equal(row.snapshot_revision, 2);
  assert.deepEqual(Object.keys(snapshot.tags), [repo]);
  assert.deepEqual(Object.keys(snapshot.branches), [`${repo}@main`]);
  assert.deepEqual(Object.keys(snapshot.repoPulls), [repo]);
  assert.deepEqual(Object.keys(snapshot.releases), [repo]);
  assert.deepEqual(Object.keys(snapshot.pulls), [pullKey]);
});

test('watcher v2 catalog reports targetCount and matches each target kind', async t => {
  const rows = [];
  const h = harness(t, { rows });
  await h.call('save', profileInput);
  const trigger = { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' };
  const v1 = { version: 1, releases: [], pulls: [] };
  const v2 = { version: 2, releases: [], tags: [], branches: [], pulls: [], repoPulls: [] };
  const cases = [
    ['release', { ...v1, releases: ['owner/release'] }],
    ['tag', { ...v2, tags: ['owner/tag'] }],
    ['branch', { ...v2, branches: [{ repo: 'owner/branch', branch: 'main' }] }],
    ['pull', { ...v1, pulls: [{ repo: 'owner/pull', number: 7 }] }],
    ['repoPull', { ...v2, repoPulls: ['owner/repo-pull'] }],
    ['all', { version: 2, releases: ['owner/all-release'], tags: ['owner/all-tag'],
      branches: [{ repo: 'owner/all-branch', branch: 'main' }], pulls: [{ repo: 'owner/all-pull', number: 8 }], repoPulls: ['owner/all-repo-pull'] }],
  ];
  for (const [index, [suffix, watchConfig]] of cases.entries()) {
    const spec = { kind: 'watcher', name: suffix, projectId: 'proj_test', trigger, enabled: false, watchConfig };
    h.db.prepare(`INSERT INTO assistant_routines (id,assistant_id,kind,project_id,state,desired_config_json,created_at,updated_at)
      VALUES (?,?,?,?, 'draft', ?,?,1)`).run('routine_' + suffix.padEnd(32, '0').slice(0, 32), assistantId, 'watcher', 'proj_test', JSON.stringify(spec), index + 1);
  }
  const started = unwrapRpc(await h.call('interviewStart', { requestId: randomUUID(), request: composerRequest }));
  const thread = rows.find(row => row.id === started.threadId);
  assert.ok(thread);
  const catalog = async input => {
    const value = await h.invoke(architectToolNames[0], input, { threadId: thread.id, projectId: thread.projectId,
      signal: new AbortController().signal });
    if (typeof value !== 'string') throw new Error(value.content?.[0]?.text ?? JSON.stringify(value));
    return JSON.parse(value);
  };
  const first = await catalog({});
  const profile = first.profiles.find(row => row.id === assistantId);
  assert.equal(profile.routineCount, cases.length);
  assert.deepEqual(profile.routines.map(row => row.targetCount), [1, 1, 1, 1, 1, 5]);
  const matches = async target => (await catalog({ target })).matches.map(row => row.routineId);
  const id = suffix => 'routine_' + suffix.padEnd(32, '0').slice(0, 32);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/release' }), [id('release')]);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/tag' }), [id('tag')]);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/branch' }), [id('branch')]);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/pull' }), []);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/pull', number: 7 }), [id('pull')]);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/repo-pull' }), [id('repoPull')]);
  assert.deepEqual(await matches({ projectId: 'proj_test', repo: 'owner/repo-pull', number: 99 }), [id('repoPull')]);
});

test('an old open PR re-entering the top 15 stays silent while a truly new one emits pr_opened', () => {
  const previous = { schemaVersion: 2, checkedAt: '2025-01-02T00:00:00.000Z', lastAlertAt: null,
    releases: {}, pulls: {}, tags: {}, branches: {}, repoPulls: { [repo]: {} } };
  const current = { ...previous, checkedAt: '2025-01-03T00:00:00.000Z',
    repoPulls: { [repo]: {
      // Created before the previous check: it re-entered the 15-PR window after an update, not opened.
      5: pullState(5, { createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2025-01-03T00:00:00.000Z' }),
      6: pullState(6, { createdAt: '2025-01-02T12:00:00.000Z' }),
      7: pullState(7) } } };
  const events = compareWatch(parseEngineSnapshot(JSON.stringify(previous)), parseEngineSnapshot(JSON.stringify(current)));
  assert.deepEqual(events.map(({ event }) => [event.kind, event.object.number]), [['pr_opened', 6]]);
});

test('v1 and v2 watcher paths emit identical inbox keys for the same PR transition', () => {
  const ref = `${repo}#7`;
  const base = pullState(7);
  const v1 = (pull, checkedAt) => ({ schemaVersion: 1, checkedAt, lastAlertAt: null,
    release: { tag: 'v1', url: 'https://github.com/get-bb/bb/releases/tag/v1' }, pulls: { [ref]: pull } });
  const v2 = (pull, checkedAt) => ({ schemaVersion: 2, checkedAt, lastAlertAt: null,
    releases: { [repo]: null }, pulls: {}, tags: {}, branches: {}, repoPulls: { [repo]: { 7: pull } } });
  const keys = after => {
    const one = compareWatch(v1(base, '2025-01-02T00:00:00.000Z'), v1(after, '2025-01-03T00:00:00.000Z'));
    const two = compareWatch(v2(base, '2025-01-04T00:00:00.000Z'), v2(after, '2025-01-05T00:00:00.000Z'));
    assert.equal(one.length, 1);
    assert.equal(two.length, 1);
    assert.equal(two[0].event.kind, one[0].event.kind);
    assert.equal(watchInboxEvent(two[0].event, two[0].transitionId).key,
      watchInboxEvent(one[0].event, one[0].transitionId).key);
  };
  keys(pullState(7, { state: 'MERGED', mergedAt: '2025-01-03T10:00:00.000Z', updatedAt: '2025-01-03T10:00:00.000Z' }));
  keys(pullState(7, { state: 'CLOSED', closedAt: '2025-01-03T11:00:00.000Z', updatedAt: '2025-01-03T11:00:00.000Z' }));
  keys(pullState(7, { reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2025-01-03T12:00:00.000Z' }));
});
