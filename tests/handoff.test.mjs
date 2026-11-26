import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantId } from './fixtures.mjs';
import { flush, harness, makeThread } from './server-fixture.mjs';

test('handoffEligibility reads only targeted threads and bindings, including archived sources and visible work', async t => {
  const visible = { visibility: 'visible', originPluginId: null };
  const rows = [
    makeThread('thr_ordinary', { ...visible, environmentId: 'env_one' }),
    makeThread('thr_no_environment', visible),
    makeThread('thr_archived', { ...visible, archivedAt: 300 }),
    makeThread('thr_work', { visibility: 'visible' }),
    makeThread('thr_marked_work', { visibility: 'visible', parentThreadId: 'thr_hidden_root' }),
    makeThread('thr_hidden_root'),
    makeThread('thr_hidden_ordinary', { originPluginId: null }),
    makeThread('thr_visible_root', visible),
    makeThread('thr_interview', visible),
    makeThread('thr_root_claim', { visibility: 'visible' }),
    makeThread('thr_interview_claim', { visibility: 'visible' }),
    makeThread('thr_legacy_claim', { visibility: 'visible' }),
    makeThread('thr_deleted', { ...visible, deletedAt: 300 }),
  ];
  const metadata = new Map([
    ['thr_marked_work', { kind: 'work-thread' }],
    ['thr_root_claim', { kind: 'assistant-root' }],
    ['thr_interview_claim', { kind: 'assistant-architect' }],
    ['thr_legacy_claim', { assistantId }],
  ]);
  const hostRows = [];
  const h = harness(t, { rows: hostRows, metadata, legacy: true });
  await flush();
  hostRows.push(...rows);
  h.importThread('thr_ordinary');
  h.threads.list.mock.resetCalls();
  h.threads.experimental_listPluginMetadata.mock.resetCalls();
  h.invalidate.mock.resetCalls();
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_visible_root', assistantId);
  h.db.prepare(`INSERT INTO assistant_interviews
    (interview_id,request_id,request_hash,project_id,nonce,thread_id,state,created_at,updated_at)
    VALUES ('interview','request','hash','proj_test','nonce','thr_interview','archived',1,1)`).run();
  h.db.prepare(`INSERT INTO assistant_work_launches
    (request_id,assistant_id,kind,project_id,request_hash,state,thread_id,created_at,updated_at,observe_state)
    VALUES ('work',?,'work-thread','proj_test','hash','linked','thr_work',1,1,'linked')`).run(assistantId);
  const changes = () => h.db.prepare('SELECT total_changes() AS count').get().count;
  const before = changes();
  const storageBefore = structuredClone(h.kv);
  const readReconciliation = t.mock.fn(async () => { throw new Error('unexpected reconciliation'); });
  h.bb.storage.kv.get = readReconciliation;

  const ids = [...rows.map(row => row.id), 'thr_missing', '__proto__'];
  const allowed = new Set(['thr_ordinary', 'thr_no_environment', 'thr_archived', 'thr_work', 'thr_marked_work']);
  assert.deepEqual(await h.call('handoffEligibility', { threadIds: [...ids, ids[0], 'thr_work'] }),
    { ok: true, data: { eligible: ids.map(threadId => ({ threadId, allowed: allowed.has(threadId) })) } });
  assert.deepEqual(h.threads.list.mock.calls.map(call => call.arguments[0]), [
    { threadIds: ids, includeHidden: true, limit: 200, archived: false },
    { threadIds: ['thr_archived', 'thr_deleted', 'thr_missing', '__proto__'], includeHidden: true, limit: 200, archived: true },
  ]);
  assert.deepEqual(h.threads.experimental_listPluginMetadata.mock.calls.map(call => call.arguments[0].threadIds), [
    ['thr_work', 'thr_marked_work', 'thr_root_claim', 'thr_interview_claim', 'thr_legacy_claim'],
  ]);
  assert.equal(readReconciliation.mock.callCount(), 0);
  assert.equal(changes(), before);
  assert.deepEqual(h.kv, storageBefore);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  assert.equal(h.invalidate.mock.callCount(), 0);
});

test('handoffEligibility checks deletedAt even if a row is returned and fails closed on a failed host read', async t => {
  const h = harness(t);
  await flush();
  const deleted = makeThread('thr_deleted', { visibility: 'visible', deletedAt: 0 });
  const ordinary = makeThread('thr_ordinary', { visibility: 'visible', originPluginId: null });
  const claimed = makeThread('thr_claimed', { visibility: 'visible' });
  h.threads.list.mock.mockImplementation(async () => [deleted, ordinary]);
  assert.deepEqual(await h.call('handoffEligibility', { threadIds: [deleted.id, ordinary.id] }), {
    ok: true, data: { eligible: [{ threadId: deleted.id, allowed: false }, { threadId: ordinary.id, allowed: true }] },
  });
  h.threads.list.mock.mockImplementation(async () => [claimed]);
  h.threads.experimental_listPluginMetadata.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal((await h.call('handoffEligibility', { threadIds: [claimed.id] })).code, 'UNAVAILABLE');
  h.threads.list.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal((await h.call('handoffEligibility', { threadIds: [claimed.id] })).code, 'UNAVAILABLE');
});

test('deletion invalidates only the source eligibility cache for that thread', async t => {
  const h = harness(t);
  await flush();
  await h.emit('thread.deleted', { thread: makeThread('thr_deleted') });
  assert.deepEqual(h.invalidate.mock.calls.map(call => call.arguments[0]), [['handoff-source:thr_deleted']]);
});

test('list distinguishes an inaccessible bound root from a saved profile ready for a first chat', async t => {
  const h = harness(t, { legacy: true });
  const [draft] = await h.call('list');
  assert.equal(draft.threadId, null);
  assert.equal(Object.hasOwn(draft, 'rootUnavailable'), false);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_unavailable', assistantId);
  const [unavailable] = await h.call('list');
  assert.equal(unavailable.threadId, null);
  assert.equal(unavailable.rootUnavailable, true);
});
