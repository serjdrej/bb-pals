import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeInboxItem } from '../inbox-service.ts';
import { compareWatchEvents, parseWatchConfig } from '../watch-evaluator.ts';
import { parseSnapshot as parseEngineSnapshot } from '../watcher-engine.ts';
import { compareV2Maps, collectV2 } from '../watcher-v2.ts';
import { watchConfig } from '../rpc.ts';
import { assistantId, profileInput } from './fixtures.mjs';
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
const pullNode = (number, state = 'OPEN') => ({ number, state, url: `https://github.com/${repo}/pull/${number}`,
  headRefOid: oid('a'), reviewDecision: null, reviews: { nodes: [] },
  statusCheckRollup: { contexts: { nodes: [] } } });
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
    repoPulls: { [repo]: { 7: { state: 'OPEN', url: `https://github.com/${repo}/pull/7`, head: oid('3'), headRefOid: oid('3'),
      reviewDecision: '', changesRequested: [], reviewIds: [], failures: [], statusState: 'NONE' } } } };
  assert.deepEqual(parseEngineSnapshot(JSON.stringify(previous)).schemaVersion, 2);
  assert.deepEqual(compareV2Maps(previous, previous, 't'), []);
  assert.deepEqual(compareV2Maps(current, previous, 't').map(event => event.kind).sort(),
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
  const pull = { state: 'OPEN', url: `https://github.com/${repo}/pull/7`, head, reviewDecision: '',
    changesRequested: [], reviewIds: [], failures: [], statusState: 'NONE' };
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
