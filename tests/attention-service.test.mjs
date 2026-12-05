import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { writeInboxItem } from '../inbox-service.ts';
import { harness, makeThread } from './server-fixture.mjs';
import { assistantId, composerRequest } from './fixtures.mjs';
import { templatePreviewInput } from '../ui-logic.ts';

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

test('suggested memory and routine seeds do not affect total or tone and are excluded for archived Pals', async t => {
  const activeRoot = makeThread('thr_attention_active', { originPluginId: null });
  const archivedRoot = makeThread('thr_attention_archived', { originPluginId: null, archivedAt: 1 });
  const h = harness(t, { rows: [activeRoot, archivedRoot] });
  await h.call('list');
  profile(h.db, 'thr_attention_active', activeRoot.id);
  profile(h.db, 'thr_attention_archived', archivedRoot.id);
  for (const id of ['thr_attention_active', 'thr_attention_archived']) {
    h.db.prepare(`INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision)
      VALUES (?,?,?,?,?,'assistant',0,0,0,0,0)`).run('mem_' + id, id, 'suggestion', 'Suggestion', 'Body');
    h.db.prepare(`INSERT INTO assistant_routine_seeds(id,assistant_id,definition_json,revision,created_at,updated_at)
      VALUES (?,?,?,1,0,0)`).run(randomUUID(), id, JSON.stringify({ kind: 'watcher', name: 'Seed' }));
  }
  const data = await summary(h);
  const entry = data.byAssistant.thr_attention_active;
  assert.deepEqual([entry.suggestedMemory, entry.routineSeeds, entry.total, entry.tone], [1, 1, 0, 'neutral']);
  assert.deepEqual([data.suggestedMemory, data.routineSeeds, data.total, data.tone], [1, 1, 0, 'neutral']);
  assert.equal(Object.hasOwn(data.byAssistant, 'thr_attention_archived'), false);
});

test('memory suggestions invalidate attention only after a committed write', async t => {
  const root = makeThread('thr_memory_root');
  const h = harness(t, { rows: [root], metadata: new Map([[root.id, { assistantId }]]), legacy: true });
  await h.call('list');
  const ctx = { threadId: root.id, projectId: root.projectId, signal: new AbortController().signal };
  h.invalidate.mock.resetCalls();
  const first = await h.invoke('bb_pals_memory_suggest', { key: 'fact', title: 'Fact', body: 'Remember this' }, ctx);
  assert.equal(typeof first, 'string', JSON.stringify(first));
  const attentionWrites = () => h.invalidate.mock.calls.map(call => call.arguments[0])
    .filter(tags => tags.includes('memory') && tags.includes('attention'));
  assert.deepEqual(attentionWrites(), [['memory', assistantId, 'attention']]);
  const repeat = await h.invoke('bb_pals_memory_suggest', { key: 'fact', title: 'Fact', body: 'Remember this' }, ctx);
  assert.equal(typeof repeat, 'string', JSON.stringify(repeat));
  assert.equal(attentionWrites().length, 1);
});

function templateSdk() {
  const host = { id: 'host_test', name: 'Test host', status: 'connected', lifecycle: { phase: 'active' } };
  const project = { id: 'proj_test', name: 'Test project', kind: 'standard', sources: [{ hostId: host.id, isDefault: true }] };
  return {
    hosts: { list: async () => [host], get: async () => host },
    projects: { list: async () => [project], defaultExecutionOptions: async () => null },
    providers: {
      list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'host' } }],
      models: async () => ({ models: ['gpt-6-terra', 'gpt-6-astra'].map(model => ({ id: model, model,
        reasoningDiscovery: 'known', isDefault: false,
        supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort })),
        supportedServiceTiers: [{ id: 'fast' }] })), selectedOnlyModels: [], modelLoadError: null }),
    },
    system: { config: async () => ({ generalSettings: { providerOrder: ['codex'] } }) },
  };
}

function automationReplies() {
  const records = new Map();
  let sequence = 0;
  const read = ({ automationId }) => {
    const value = records.get(automationId);
    if (!value) throw Object.assign(new Error('missing'), { status: 404 });
    return value;
  };
  const external = input => {
    const { execution } = input;
    return { id: 'auto_' + ++sequence, projectId: input.projectId, name: input.name,
      enabled: input.enabled ?? true, trigger: input.trigger, createdByThreadId: null, origin: input.origin ?? 'human',
      execution: execution.mode === 'script'
        ? { ...execution, timeoutMs: execution.timeoutMs ?? 120000, workingDirectory: execution.workingDirectory ?? { type: 'automation-storage' },
            resolvedWorkingDirectory: '/storage', scriptFile: 'script.sh', storedScriptPath: '/storage/script.sh' }
        : execution,
      nextRunAt: 1000, lastRunAt: null, runCount: 0, lastRunStatus: null,
      lastRunThreadId: null, lastError: null, createdAt: 100, updatedAt: 100 };
  };
  const withoutResolved = value => {
    if (value.execution.mode !== 'script') return value;
    const { resolvedWorkingDirectory, ...execution } = value.execution;
    return { ...value, execution };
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

test('template creation and seed activation invalidate attention', async t => {
  const h = harness(t, { sdk: templateSdk(), rpcReplies: automationReplies() });
  const route = { kind: 'host', hostId: 'host_test', projectId: 'proj_test' };
  const previewInput = templatePreviewInput('builtin:releases', 1, route);
  const preview = await h.call('templatePreview', previewInput);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  h.invalidate.mock.resetCalls();
  const created = await h.call('templateCreateProfile', { ...previewInput, requestId: randomUUID(), draft: preview.data.draft });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention') &&
    call.arguments[0].includes(created.data.assistantId)));

  const seeds = await h.call('routineSeedList', { assistantId: created.data.assistantId });
  assert.equal(seeds.ok, true, JSON.stringify(seeds));
  const [seed] = seeds.data;
  const spec = { kind: 'watcher', name: seed.seed.name, projectId: 'proj_test', trigger: seed.seed.trigger, enabled: false,
    watchConfig: { version: 1, releases: ['owner/repo'], pulls: [] } };
  h.invalidate.mock.resetCalls();
  const activated = await h.call('routineSeedActivate', { assistantId: created.data.assistantId, seedId: seed.seedId,
    expectedRevision: seed.revision, requestId: randomUUID(), spec });
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention')));
});
