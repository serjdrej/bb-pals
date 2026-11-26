import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyThreadRole } from '../thread-roles.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const empty = { tools: [], skills: [] };
const start = { id: assistantId, request: composerRequest };

test('the pure classifier gives exclusions precedence over every local and metadata claim', () => {
  const thread = makeThread('thr_root');
  const input = { thread, pluginMetadata: { assistantId }, pluginOrigin: true, boundAssistantId: assistantId,
    knownWork: false, imported: true, historical: true };
  for (const kind of ['work-thread', 'launched-thread'])
    assert.equal(classifyThreadRole({ ...input, pluginMetadata: { assistantId, kind } }).role, 'work');
  assert.equal(classifyThreadRole({ ...input, knownWork: true, pluginMetadata: null }).role, 'work');
  assert.equal(classifyThreadRole({ ...input, pluginMetadata: null }).role, 'unavailable');
  assert.equal(classifyThreadRole({ ...input, pluginMetadata: { kind: 'future', assistantId } }).role, 'foreign');
  for (const patch of [{ parentThreadId: 'parent' }, { sourceThreadId: 'source' }, { deletedAt: 0 }])
    assert.equal(classifyThreadRole({ ...input, thread: { ...thread, ...patch } }).role, 'foreign');
  assert.deepEqual(classifyThreadRole({ ...input, pluginMetadata: {} }), { role: 'root', assistantId });
});

test('excluded configured threads cannot acquire a profile or inject instructions', async t => {
  const rows = [];
  const metadata = new Map();
  const h = harness(t, { legacy: true, rows, metadata });
  await h.call('list');
  for (const [id, patch, meta] of [
    ['work', {}, { kind: 'work-thread', assistantId }],
    ['launch', {}, { kind: 'launched-thread' }],
    ['unknown', {}, { kind: 'other', assistantId }],
    ['child', { parentThreadId: 'thr_parent' }, {}],
    ['fork', { sourceThreadId: 'thr_source' }, { assistantId }],
    ['deleted', { deletedAt: 0 }, {}],
    ['forged', { originPluginId: null }, { assistantId }],
  ]) {
    const thread = makeThread('thr_' + id, patch);
    rows.push(thread);
    metadata.set(thread.id, meta);
    h.importThread(thread.id);
    assert.deepEqual((await h.call('list')).map(p => p.threadId), [null], id);
    assert.deepEqual(h.configure({ thread, pluginMetadata: meta }), empty, id);
  }
});

test('both local work ID indexes override an existing binding, empty metadata and settings', async t => {
  for (const table of ['launch', 'inbox']) {
    const thread = makeThread('thr_' + table);
    const h = harness(t, { rows: [thread], importedId: thread.id });
    assert.equal((await h.call('list'))[0].threadId, thread.id);
    if (table === 'launch')
      h.db.prepare(`INSERT INTO assistant_work_launches
        (request_id,assistant_id,kind,project_id,request_hash,state,thread_id,created_at,updated_at,observe_state)
        VALUES ('r',?,'launched-thread','proj_a','h','linked',?,1,1,'linked')`)
        .run(thread.id, thread.id);
    else
      h.db.prepare(`INSERT INTO assistant_inbox_items VALUES
        ('i',?,'watch','event','k','t','e','{}',NULL,'urgent','open',NULL,?,1,1,1,0,NULL)`).run(thread.id, thread.id);
    for (const meta of [{}, { assistantId: thread.id, kind: 'assistant-root' }])
      assert.deepEqual(h.configure({ thread, pluginMetadata: meta }), empty);
    assert.equal((await h.call('list'))[0].threadId, null);
  }
});

test('a failed namespace read defers the whole historical match until both archive pages are known', async t => {
  const first = makeThread('thr_first');
  const last = makeThread('thr_last', { archivedAt: 1 });
  const archived = Array.from({ length: 200 }, (_, i) => makeThread('thr_old_' + i, { archivedAt: 1, sourceThreadId: first.id }));
  const h = harness(t, { legacy: true, rows: [first, ...archived, last],
    metadata: new Map([[first.id, { assistantId }], [last.id, { assistantId }]]) });
  const read = h.threads.experimental_listPluginMetadata;
  const mock = t.mock.method(h.threads, 'experimental_listPluginMetadata', args => {
    if (args.threadIds.includes(last.id)) throw Error('offline');
    return read(args);
  });
  await assert.rejects(h.call('list'), /offline/);
  assert.equal(h.kv.size, 0);
  assert.deepEqual(h.configure({ thread: first, pluginMetadata: { assistantId } }), empty);
  mock.mock.restore();
  assert.equal((await h.call('list'))[0].threadId, null);
  assert.match(h.warn.mock.calls.at(-1).arguments[0], /thr_first.*thr_last/);
  h.reload();
  await assert.rejects(h.call('start', start), { code: 'CONFLICT' });
  await assert.rejects(h.call('discardDraft', { id: assistantId }), { code: 'CONFLICT' });
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  last.deletedAt = 42;
  assert.equal((await h.call('list'))[0].threadId, first.id);
});

test('anonymous historical import closes across reload and explicit external import requires a successful namespace read', async t => {
  const rows = [makeThread('thr_old')];
  const h = harness(t, { rows });
  assert.deepEqual((await h.call('list')).map(p => p.id), ['thr_old']);
  const later = makeThread('thr_later');
  const external = makeThread('thr_external', { originPluginId: null });
  rows.push(later, external);
  h.reload();
  assert.deepEqual((await h.call('list')).map(p => p.id), ['thr_old']);
  h.importThread(external.id);
  const read = h.threads.experimental_listPluginMetadata;
  const mock = t.mock.method(h.threads, 'experimental_listPluginMetadata', args => {
    if (args.threadIds.includes(external.id)) throw Error('offline');
    return read(args);
  });
  await assert.rejects(h.call('list'), /offline/);
  assert.deepEqual(h.configure({ thread: external, pluginMetadata: {} }), empty);
  mock.mock.restore();
  assert.deepEqual((await h.call('list')).map(p => p.id), [external.id, 'thr_old']);
  h.importThread('');
  assert.equal((await h.call('list')).find(p => p.id === external.id).threadId, external.id);
});

test('first configure consumes the persisted nonce before spawn replies, including loss of the ACK', async t => {
  const rows = [];
  const metadata = new Map();
  const h = harness(t, { rows, metadata });
  await h.call('save', profileInput);
  const thread = makeThread('thr_first_turn');
  const state = () => h.db.prepare('SELECT root_thread_id, root_start_nonce FROM assistant_profiles').get();
  h.threads.spawn.mock.mockImplementation(async ({ pluginMetadata }) => {
    const { startNonce } = pluginMetadata;
    assert.deepEqual({ ...state() }, { root_thread_id: null, root_start_nonce: startNonce });
    for (const patch of [
      { origin: { pluginId: null } }, { pluginMetadata: { ...pluginMetadata, startNonce: 'wrong' } },
      { pluginMetadata: { ...pluginMetadata, assistantId: 'thr_wrong' } },
      { pluginMetadata: { ...pluginMetadata, kind: 'work-thread' } },
    ]) assert.deepEqual(h.configure({ thread, pluginMetadata, ...patch }), empty);
    assert.equal(state().root_start_nonce, startNonce);
    assert.ok(h.configure({ thread, pluginMetadata }).instructions.includes(profileInput.instructions));
    assert.deepEqual({ ...state() }, { root_thread_id: thread.id, root_start_nonce: null });
    assert.deepEqual(h.configure({ thread: makeThread('thr_replay'), pluginMetadata }), empty);
    rows.push(thread);
    metadata.set(thread.id, pluginMetadata);
    throw Error('lost ACK');
  });
  await assert.rejects(h.call('start', start), /lost ACK/);
  h.reload();
  assert.deepEqual(await h.call('start', start), { threadId: thread.id });
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('confirmed rejection releases only the pending first start for a corrected request', async t => {
  const h = harness(t);
  await h.call('save', profileInput);
  const rejected = t.mock.method(h.threads, 'spawn', async () => {
    throw Object.assign(Error('invalid request'), { status: 422, code: 'invalid_input' });
  });
  await assert.rejects(h.call('start', start), { code: 'invalid_input' });
  rejected.mock.restore();
  h.reload();
  assert.ok((await h.call('start', { ...start, request: { ...composerRequest, model: 'corrected' } })).threadId);
});

test('a pending start recovers its archived root by nonce after reload without a second spawn', async t => {
  const rows = [];
  const metadata = new Map();
  const h = harness(t, { rows, metadata });
  await h.call('save', profileInput);
  let seed;
  h.threads.spawn.mock.mockImplementation(async args => { seed = args.pluginMetadata; throw Error('lost ACK'); });
  await assert.rejects(h.call('start', start), /lost ACK/);
  await h.call('save', { ...profileInput, avatar: null });
  await assert.rejects(h.call('start', start), { code: 'LAUNCH_UNCERTAIN' });
  const thread = makeThread('thr_recovered', { archivedAt: 20 });
  rows.push(thread);
  metadata.set(thread.id, seed);
  h.reload();
  assert.deepEqual(await h.call('start', start), { threadId: thread.id });
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('duplicate pending nonce claimants stay isolated both during and after reload reconciliation', async t => {
  const rows = [];
  const metadata = new Map();
  const h = harness(t, { legacy: true, rows, metadata });
  await h.call('list');
  h.threads.spawn.mock.mockImplementation(async ({ pluginMetadata }) => {
    for (const id of ['thr_first', 'thr_second']) {
      rows.push(makeThread(id));
      metadata.set(id, pluginMetadata);
    }
    throw Error('lost ACK');
  });
  await assert.rejects(h.call('start', start), /lost ACK/);
  const check = () => {
    for (const thread of rows) assert.deepEqual(h.configure({ thread, pluginMetadata: metadata.get(thread.id) }), empty);
  };
  h.reload();
  check();
  await assert.rejects(h.call('start', start), { code: 'CONFLICT' });
  check();
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('start detects a spawn reply that differs from the already configured root', async t => {
  const rows = [];
  const metadata = new Map();
  const h = harness(t, { legacy: true, rows, metadata });
  h.threads.spawn.mock.mockImplementation(async ({ pluginMetadata }) => {
    const root = makeThread('thr_real');
    rows.push(root);
    metadata.set(root.id, pluginMetadata);
    assert.ok(h.configure({ thread: root, pluginMetadata }).instructions);
    return makeThread('thr_wrong');
  });
  await assert.rejects(h.call('start', start), { code: 'TARGET_CHANGED' });
  assert.deepEqual(await h.call('start', start), { threadId: 'thr_real' });
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('architect claims reserve the namespace and need a valid, independent binding or nonce', () => {
  const thread = makeThread('thr_architect');
  const interview = { interview_id: 'interview', project_id: thread.projectId, nonce: 'nonce', thread_id: null, state: 'starting' };
  const pluginMetadata = { kind: 'assistant-architect', interviewId: interview.interview_id, nonce: interview.nonce };
  const input = { thread, pluginMetadata, pluginOrigin: true, knownWork: false, historical: true, imported: true };
  const check = patch => classifyThreadRole({ ...input, interview, ...patch });
  assert.deepEqual(check({}), { role: 'architect', interviewId: 'interview', pending: true });
  const bound = { ...interview, thread_id: thread.id, state: 'open' };
  assert.deepEqual(check({ interview: bound }), { role: 'architect', interviewId: 'interview', pending: false });
  for (const patch of [
    { interview: undefined }, { pluginOrigin: false }, { knownWork: true }, { boundAssistantId: assistantId },
    { pluginMetadata: { ...pluginMetadata, nonce: 'copied' } }, { pluginMetadata: { assistantId }, interview: bound },
    { interview: { ...interview, state: 'uncertain' } }, { interview: { ...bound, state: 'archived' } },
    { interview: bound, thread: { ...thread, id: 'thr_forged' } },
    ...[{ projectId: 'proj_other' }, { parentThreadId: 'thr_parent' }, { sourceThreadId: 'thr_fork' },
      { lifecycleOwnerThreadId: 'thr_owner' }, { archivedAt: 0 }, { deletedAt: 0 }].map(patch => ({ thread: { ...thread, ...patch } })),
  ]) assert.deepEqual(check(patch), { role: 'foreign' }, JSON.stringify(patch));
  assert.deepEqual(check({ interview: undefined, pluginOrigin: false, pluginMetadata: {}, boundAssistantId: assistantId }),
    { role: 'root', assistantId });
});
