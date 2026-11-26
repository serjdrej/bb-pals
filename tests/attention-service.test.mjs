import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeInboxItem } from '../inbox-service.ts';
import { harness, makeThread } from './server-fixture.mjs';

function profile(db, id, root = null) {
  db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id)
    VALUES (?,?,'','{}',0,?)`).run(id, id, root);
  return id;
}

function card(db, assistantId, key, importance = 'normal') {
  return writeInboxItem(db, { assistantId, key, source: 'watch', kind: 'event',
    title: 'Карточка', evidence: 'Событие', importance }, Date.now()).item;
}

async function summary(h) {
  const response = await h.call('attentionSummary');
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.data;
}

const counts = ({ open, urgent, unreadRoots, pendingRoots, total, tone }) =>
  [open, urgent, unreadRoots, pendingRoots, total, tone];

test('attention includes an imported hidden root and counts pending and unread mutually exclusively', async t => {
  const root = makeThread('thr_pilot', { originPluginId: null, hasPendingInteraction: true, latestAttentionAt: 110, lastReadAt: 100 });
  const h = harness(t, { rows: [root], importedId: root.id });
  await h.call('list');
  card(h.db, root.id, 'normal');
  assert.deepEqual(counts((await summary(h)).byAssistant[root.id]), [1, 0, 0, 1, 2, 'warning']);
  root.hasPendingInteraction = false;
  assert.deepEqual(counts(await summary(h)), [1, 0, 1, 0, 2, 'neutral']);
  card(h.db, root.id, 'urgent', 'urgent');
  assert.deepEqual(counts(await summary(h)), [2, 1, 1, 0, 3, 'critical']);
  root.lastReadAt = root.latestAttentionAt;
  assert.deepEqual(counts(await summary(h)), [2, 1, 0, 0, 2, 'critical']);
  const lookup = h.threads.list.mock.calls.at(-1).arguments[0];
  assert.deepEqual(lookup, { threadIds: [root.id], archived: false, includeHidden: true, limit: 200 });
});

test('archived profiles are excluded and a deleted, missing or service thread contributes no chat attention', async t => {
  const rows = [
    makeThread('thr_archived', { originPluginId: null, archivedAt: 1, hasPendingInteraction: true }),
    makeThread('thr_deleted', { originPluginId: null, deletedAt: 1, hasPendingInteraction: true }),
    makeThread('thr_work', { originPluginId: null, latestAttentionAt: 300 }),
    makeThread('thr_child', { originPluginId: null, parentThreadId: 'thr_archived', latestAttentionAt: 300 }),
  ];
  const h = harness(t, { rows, metadata: new Map([['thr_work', { kind: 'work-thread' }]]) });
  await h.call('list');
  for (const { id } of rows) card(h.db, profile(h.db, id, id), 'seed', id === 'thr_archived' ? 'urgent' : 'normal');
  const draft = profile(h.db, 'thr_draft');
  const draftCard = card(h.db, draft, 'seed');
  const archivedCard = card(h.db, 'thr_archived', 'snoozed');
  const due = Date.now() + 60_000;
  const snooze = h.db.prepare("UPDATE assistant_inbox_items SET status='snoozed',snoozed_until=? WHERE id=?");
  snooze.run(due - 30_000, archivedCard.id);
  snooze.run(due, draftCard.id);
  const sleep = await summary(h);
  assert.equal(Object.hasOwn(sleep.byAssistant, 'thr_archived'), false);
  assert.equal(sleep.nextWakeAt, due);
  assert.deepEqual(counts(sleep), [3, 0, 0, 0, 3, 'neutral']);
  snooze.run(1, draftCard.id);
  const woken = await summary(h);
  assert.equal(woken.nextWakeAt, null);
  assert.deepEqual(counts(woken.byAssistant[draft]), [1, 0, 0, 0, 1, 'neutral']);
});

test('attention preserves full counts and looks up bound roots in batches up to 200', async t => {
  const threads = [];
  const h = harness(t, { rows: threads });
  await h.call('list');
  for (let i = 0; i < 201; i++) {
    const id = 'thr_batch' + i;
    threads.push(makeThread(id, { originPluginId: null, latestAttentionAt: i < 100 ? 10 : 0 }));
    profile(h.db, id, id);
  }
  for (const count of [0, 1, 9, 10, 99, 100]) {
    const id = profile(h.db, 'thr_count' + count);
    for (let i = 0; i < count; i++) card(h.db, id, 'item' + i);
  }
  h.threads.list.mock.resetCalls();
  const data = await summary(h);
  for (const count of [0, 1, 9, 10, 99, 100]) assert.equal(data.byAssistant['thr_count' + count].total, count);
  assert.equal(data.unreadRoots, 100);
  assert.equal(data.total, 319);
  assert.deepEqual(h.threads.list.mock.calls.map(call => call.arguments[0].threadIds.length), [200, 1]);
});

test('only bound root events invalidate attention and bursts are coalesced alongside inbox and binding changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = makeThread('thr_pilot', { originPluginId: null });
  const h = harness(t, { rows: [root], importedId: root.id });
  await h.call('list');
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention')));
  h.invalidate.mock.resetCalls();
  const attentionInvalidations = () => h.invalidate.mock.calls.map(call => call.arguments[0]).filter(tags => tags.includes('attention'));
  const events = ['thread.idle', 'thread.active', 'thread.failed', 'thread.archived', 'thread.unarchived',
    'thread.deleted', 'interaction.pending', 'experimental_thread.read'];
  for (const event of events) await h.emit(event, { thread: makeThread('thr_unrelated') });
  t.mock.timers.tick(51);
  assert.equal(attentionInvalidations().length, 0);
  for (const event of events) await h.emit(event, { thread: root });
  t.mock.timers.tick(51);
  assert.deepEqual(attentionInvalidations(), [['attention']]);
  for (const event of events) {
    await h.emit(event, { thread: root });
    t.mock.timers.tick(51);
  }
  assert.equal(attentionInvalidations().length, events.length + 1);
  const item = card(h.db, root.id, 'new');
  assert.equal((await h.call('inboxSetState', { itemId: item.id, expectedRevision: item.revision, action: 'resolve' })).ok, true);
  assert.deepEqual(h.invalidate.mock.calls.at(-1).arguments[0], ['inbox', 'inbox-counts', 'attention']);
  h.threads.list.mock.mockImplementation(async () => { throw Error('private SDK details'); });
  assert.equal((await h.call('attentionSummary')).code, 'UNAVAILABLE');
});
