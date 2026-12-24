import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';
import { upsertInboxItem, writeInboxItem } from '../inbox-service.ts';
import { autonomyToolNames } from '../work-roles.ts';

const owner = { assistantId };
const second = 'asst_00000000-0000-4000-8000-000000000002';
const names = ['bb_pals_inbox_upsert', 'bb_pals_propose_thread', 'bb_pals_memory_suggest'];
const newRootNames = ['bb_pals_self_status', 'bb_pals_inbox_list', 'bb_pals_work_result_get', 'bb_pals_memory_upsert_state'];
const event = { key: 'checks', title: 'Проверки', evidence: 'CI failed' };
const proposal = { key: event.key, title: 'Обновить CI', objective: 'Investigate', expectedResult: 'Green build' };
const note = { key: 'lang', title: 'Язык', body: 'Русский' };
const github = { kind: 'github', repo: 'get-bb/bb', url: 'https://github.com/get-bb/bb/pull/42#discussion_r12' };
const manual = { ...owner, ...note, pinned: false, active: true };

test('workPrepare for a profile returns stored preferences and omits item fields', async t => {
  const h = harness(t);
  const model = { providerId: 'codex', model: 'test-model', reasoningLevel: 'low' };
  for (const preferences of [
    profileInput.preferences,
    { ...profileInput.preferences, model },
    { projectId: 'proj_' + 'p'.repeat(128), hostId: 'host_' + 'h'.repeat(128), model },
  ]) {
    await h.call('save', { ...profileInput, preferences });
    const result = await h.call('workPrepare', owner);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.data.preferences, preferences);
    assert.equal(result.data.title, profileInput.name);
    assert.ok(result.data.initialPrompt.includes(profileInput.name));
    assert.equal('itemRevision' in result.data, false);
    assert.equal('existingThreadId' in result.data, false);
  }
});

async function setup(t, options = {}) {
  const root = makeThread('thr_assistant');
  const rows = [root], metadata = new Map([[root.id, owner]]);
  const h = harness(t, { rows, metadata, legacy: true, ...options });
  await h.call('list');
  const ctx = { threadId: root.id, projectId: root.projectId, signal: new AbortController().signal };
  async function tool(i, params, context = ctx) {
    const output = await h.invoke(names[i], params, context);
    return typeof output === 'string' ? JSON.parse(output) : JSON.parse(output.content[0].text);
  }
  async function rpc(method, params) {
    const result = await h.call(method, params);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  }
  const item = itemId => rpc('inboxGet', { itemId });
  return { ...h, rows, root, metadata, ctx, tool, rpc, item };
}

test('native registration, trusted owner and cancellation across the SDK boundary', async t => {
  const h = await setup(t);
  assert.deepEqual([...h.tools.keys()], [...names, ...newRootNames, 'bb_pals_work_report',
    ...Object.values(autonomyToolNames), 'bb_pals_catalog_summary', 'bb_pals_blueprint_set']);
  assert.deepEqual(h.configure({ thread: h.root, pluginMetadata: owner }).tools, [...names, ...newRootNames, autonomyToolNames.status]);
  const params = [event, proposal, note];
  for (const [i, name] of names.entries()) {
    for (const field of ['threadId', 'assistantId', 'source', 'permissionMode']) {
      assert.equal(h.tools.get(name).parameters.safeParse({ ...params[i], [field]: 'x' }).success, false);
    }
    for (const ctx of [{ threadId: 'thr_other' }, { projectId: 'proj_other' }, { signal: AbortSignal.abort() }])
      assert.equal((await h.tool(i, params[i], { ...h.ctx, ...ctx })).code, 'FORBIDDEN');
  }
  for (const patch of [{ parentThreadId: 'thr_parent' }, { sourceThreadId: 'thr_source' }, { deletedAt: 1 }]) {
    Object.assign(h.root, patch);
    assert.deepEqual(h.configure({ thread: h.root, pluginMetadata: owner }), { tools: [], skills: [] });
    assert.equal((await h.tool(0, event)).code, 'FORBIDDEN');
    Object.assign(h.root, makeThread(h.root.id));
  }
  for (const kind of ['work-thread', 'launched-thread', 'unknown']) {
    h.metadata.set(h.root.id, { ...owner, kind });
    assert.equal((await h.tool(0, event)).code, 'FORBIDDEN');
    assert.deepEqual(h.configure({ thread: h.root, pluginMetadata: h.metadata.get(h.root.id) }), { tools: [], skills: [] });
  }
  h.metadata.set(h.root.id, owner);
  const get = h.threads.get;
  const abort = new AbortController();
  const flip = t.mock.method(h.threads, 'get', args => {
    assert.equal(args.signal, abort.signal);
    abort.abort();
    return get(args);
  });
  assert.equal((await h.tool(2, note, { ...h.ctx, signal: abort.signal })).code, 'FORBIDDEN');
  flip.mock.restore();
  await h.call('save', { ...profileInput, id: second });
  t.mock.method(h.threads, 'get', args => {
    h.db.prepare('UPDATE assistant_profiles SET root_thread_id=NULL WHERE id=?').run(assistantId);
    h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(h.root.id, second);
    return get(args);
  });
  assert.equal((await h.tool(0, event)).code, 'FORBIDDEN');
  assert.equal((await h.rpc('inboxCounts')).open, 0);
  assert.equal((await h.rpc('memoryList', owner)).blocks.length, 0);
});

test('pure merge and transactional watch writer preserve decisions, identity and links', async t => {
  const h = await setup(t);
  const input = { ...owner, ...event, key: ' cafe\u0301 ', source: 'watch', kind: 'event', sourceRef: github };
  const { item } = upsertInboxItem(null, input, 10, 'fixed');
  assert.equal(item.dedupeKey, 'event/café');
  const previous = Object.freeze({ ...item, status: 'snoozed', snoozedUntil: 800, workThreadId: 'thr_work' });
  const same = upsertInboxItem(previous, { ...input, key: 'event/café' }, 20, 'ignored');
  assert.deepEqual(same, { item: { ...previous, lastSeenAt: 20 }, changed: false });
  const edit = upsertInboxItem(previous, { ...input, evidence: 'new' }, 30, 'ignored');
  assert.deepEqual(edit.item, { ...previous, evidence: 'new', revision: 1, updatedAt: 30, lastSeenAt: 30 });
  h.db.exec('BEGIN IMMEDIATE');
  writeInboxItem(h.db, input, 100);
  h.db.exec('ROLLBACK');
  assert.equal((await h.rpc('inboxCounts')).open, 0);
});

test('tool source validation, namespace separation and status-preserving deduplication', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = await setup(t);
  const { itemId } = await h.tool(0, { ...event, sourceRef: github });
  const initial = await h.item(itemId);
  assert.equal(initial.dedupeKey, 'event/checks');
  assert.deepEqual(initial.sourceRef, github);
  t.mock.timers.setTime(2000);
  assert.equal((await h.tool(0, { ...event, sourceRef: github })).itemId, itemId);
  assert.deepEqual(await h.item(itemId), { ...initial, lastSeenAt: 2000 });
  const opened = await h.tool(1, proposal);
  assert.match(opened.link, /^\/plugins\/bb-pals\/pals\/inbox\/item\/.+\/work$/);
  const idea = await h.item(opened.itemId);
  assert.deepEqual([idea.kind, idea.dedupeKey, idea.sourceRef], ['launch_proposal', 'launch/checks', { kind: 'chat' }]);
  await h.rpc('inboxSetState', { itemId, expectedRevision: 0, action: 'resolve' });
  const resolved = await h.rpc('inboxSetState', { itemId, expectedRevision: 0, action: 'resolve' });
  assert.equal(resolved.revision, 1);
  await h.tool(0, { ...event, evidence: 'updated', importance: 'urgent' });
  assert.deepEqual([(await h.item(itemId)).status, (await h.item(itemId)).revision], ['resolved', 2]);
  assert.equal((await h.call('inboxSetState', { itemId, expectedRevision: 1, action: 'reopen' })).code, 'CONFLICT');
  const release = 'https://github.com/get-bb/bb/releases/tag/';
  for (const url of ['http://github.com/get-bb/bb/pull/42','https://github.com.evil/get-bb/bb/pull/42',
    'https://github.com:8443/get-bb/bb/pull/42', 'https://user:pass@github.com/get-bb/bb/pull/42',
    github.url + '?q=1', github.url + '\n', github.url.replace('discussion_r12','bad'),
    github.url.replace('get-bb','other'), github.url.replace('github.com','github.com\\@evil'),
    ...['%0aevil', '%5Cevil', '%2e%2e/foo', 'a%2F..%2Fevil', '%ZZ', '%252e%252e'].map(x => release + x)]) {
    assert.equal(h.tools.get(names[0]).parameters.safeParse({ ...event, sourceRef: { ...github, url } }).success, false, url);
  }
  assert.equal(h.tools.get(names[1]).parameters.safeParse({ ...proposal, sourceRef: { kind: 'chat', threadId: 'thr_x' } }).success, false);
  assert.ok((await h.tool(0, { ...event, sourceRef: { ...github, url: release + 'feature/v1.2.3' } })).itemId);
});

test('keyset pagination includes tie breakers and filter, counts stay global and use no SDK calls', async t => {
  const h = await setup(t);
  await h.call('save', { ...profileInput, id: second });
  const write = (id, key, importance, now) => writeInboxItem(h.db,
    { ...event, key, assistantId: id, source: 'watch', kind: 'event', importance }, now).item;
  const a = write(assistantId,'a','normal',200), b = write(second,'a','normal',200);
  const c = write(assistantId,'c','urgent',100), d = write(second,'d','urgent',300);
  const expected = [d.id,c.id,...[a.id,b.id].sort()];
  const calls = h.threads.list.mock.callCount();
  let cursor;
  for (const id of expected) {
    const page = await h.rpc('inboxList', { status: 'open', limit: 1, cursor });
    assert.deepEqual(page.items.map(i => i.id), [id]);
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      for (const patch of [{ status: 'resolved' }, owner, { cursor: cursor + '=' }])
        assert.equal((await h.call('inboxList', { status: 'open', cursor, ...patch })).code, 'INVALID_CONFIG');
    }
  }
  assert.equal(cursor, undefined);
  const counts = await h.rpc('inboxCounts', { assistantIds: [second] });
  assert.deepEqual([counts.open, counts.urgent, counts.byAssistant], [4,2,{ [second]: { open: 2, urgent: 1 } }]);
  assert.equal(h.threads.list.mock.callCount(), calls);
});

for (const method of ['inboxGet','inboxCounts','inboxList','inboxSetState'])
  test('snoozed items wake at serverNow before ' + method, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const h = await setup(t);
    const { itemId } = await h.tool(0, event);
    const snooze = { itemId, expectedRevision: 0, action: 'snooze', until: 2000 };
    await h.rpc('inboxSetState', snooze);
    assert.equal((await h.rpc('inboxCounts')).nextWakeAt, 2000);
    assert.equal((await h.rpc('inboxList', { status: 'open' })).items.length, 0);
    assert.equal((await h.rpc('inboxSetState', snooze)).revision, 1);
    t.mock.timers.setTime(2000);
    const args = { inboxCounts: {}, inboxList: { status: 'open' }, inboxGet: { itemId },
      inboxSetState: { itemId, expectedRevision: 1, action: 'resolve' } };
    const response = await h.call(method, args[method]);
    if (method === 'inboxSetState') assert.equal(response.code, 'CONFLICT');
    else assert.equal(response.ok, true);
    const row = h.db.prepare('SELECT status,snoozed_until,revision FROM assistant_inbox_items').get();
    assert.deepEqual({ ...row }, { status: 'open', snoozed_until: null, revision: 2 });
    const counts = await h.rpc('inboxCounts');
    assert.deepEqual([counts.open, counts.serverNow, counts.nextWakeAt], [1,2000,null]);
    assert.deepEqual(h.invalidate.mock.calls.at(-1).arguments, [['inbox','inbox-counts','attention']]);
  });

test('rolling agent quotas, exact repeats and human/watch operations at capacity', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = await setup(t);
  let first;
  for (let hour = 0; hour < 5; hour++) {
    t.mock.timers.setTime(1000 + hour * 3600000);
    for (let i = 0; i < 20; i++) {
      const result = await h.tool(0, { ...event, key: hour + '/' + i });
      assert.ok(result.itemId);
      first ??= result.itemId;
    }
    assert.equal((await h.tool(1, proposal)).code, 'LIMIT_REACHED');
  }
  t.mock.timers.setTime(1000 + 5 * 3600000);
  await h.rpc('inboxSetState', { itemId: first, expectedRevision: 0, action: 'snooze', until: Date.now()+10000 });
  assert.equal((await h.tool(1, proposal)).code, 'LIMIT_REACHED');
  writeInboxItem(h.db, { ...event, ...owner, source: 'watch', kind: 'event' }, Date.now());
  await h.rpc('inboxSetState', { itemId: first, expectedRevision: 1, action: 'resolve' });
  assert.ok((await h.tool(1, proposal)).itemId);
  const change = i => h.tool(0, { ...event, key: '0/0', title: String(i) });
  for (let i = 0; i < 29; i++) assert.equal((await change(i)).itemId, first);
  assert.equal((await change(29)).code, 'LIMIT_REACHED');
  assert.equal((await change(28)).itemId, first);
  assert.equal((await h.item(first)).title, '28');
  assert.equal((await h.tool(2, note)).code, 'LIMIT_REACHED');
  assert.equal((await h.rpc('memoryList', owner)).blocks.length, 0);
  await h.rpc('memoryPut', manual);
  t.mock.timers.setTime(Date.now() + 60000);
  assert.equal((await change(30)).itemId, first);
});

test('work composer starts independent roots and preserves event decisions and profile isolation', async t => {
  const h = await setup(t, { locale: 'ru' });
  await h.rpc('sopSave', { ...owner, expectedRevision: 0, text: 'PRIVATE SOP' });
  await h.rpc('memoryPut', { ...manual, body: 'PRIVATE MEMORY' });
  await h.call('save', { ...profileInput, id: second });
  for (const [kind, args] of [['work-thread', { ...event, sourceRef: github }], ['launched-thread', proposal], ['launched-thread', null]]) {
    const itemId = args ? (await h.tool(kind === 'work-thread' ? 0 : 1, args)).itemId : undefined;
    if (itemId) {
      assert.equal((await h.call('workPrepare', { assistantId: second, itemId })).code, 'FORBIDDEN');
      assert.equal((await h.rpc('workGet', { itemId })).state, 'ready');
    }
    const before = h.threads.spawn.mock.callCount();
    const draft = await h.rpc('workPrepare', { ...owner, itemId });
    assert.equal(h.threads.spawn.mock.callCount(), before);
    assert.deepEqual(draft.preferences, profileInput.preferences);
    assert.doesNotMatch(draft.initialPrompt, /PRIVATE/);
    assert.match(draft.initialPrompt, /Ожидаемый результат/);
    assert.ok(draft.initialPrompt.includes(itemId ?? assistantId));
    if (args === proposal) assert.ok(draft.initialPrompt.includes(proposal.expectedResult));
    if (kind === 'work-thread') assert.ok(draft.initialPrompt.includes(github.url));
    const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
    const { threadId, ...out } = await h.rpc('workStart', input);
    assert.deepEqual(out, { reused: false, canSpawnChild: true, visibility: 'visible' });
    const [sent] = h.threads.spawn.mock.calls.at(-1).arguments;
    assert.deepEqual(sent, { ...composerRequest, title: draft.title, visibility: 'visible',
      pluginMetadata: { kind, sourceAssistantId: assistantId, requestId: draft.requestId, ...(itemId ? { inboxItemId: itemId } : {}) } });
    const work = h.rows.find(row => row.id === threadId);
    assert.deepEqual([work.parentThreadId, work.sourceThreadId, work.lifecycleOwnerThreadId], [null,null,null]);
    assert.deepEqual(h.configure({ thread: work, pluginMetadata: sent.pluginMetadata }).tools, ['bb_pals_work_report']);
    assert.equal((await h.tool(2, note, { ...h.ctx, threadId })).code, 'FORBIDDEN');
    assert.equal((await h.rpc('workStart', input)).reused, true);
    assert.equal((await h.call('workStart', { ...input, request: { ...composerRequest, model: 'changed' } })).code, 'CONFLICT');
    if (itemId) {
      assert.equal((await h.rpc('workPrepare', { ...owner, itemId })).existingThreadId, threadId);
      assert.equal((await h.item(itemId)).status, args === proposal ? 'resolved' : 'open');
      assert.equal((await h.rpc('workStart', { ...input, requestId: randomUUID() })).threadId, threadId);
    }
    assert.equal(h.threads.spawn.mock.callCount(), before + 1);
  }
  const copyId = 'asst_' + randomUUID();
  await h.rpc('cloneProfile', { id: assistantId, draftId: copyId });
  const copy = (await h.call('list')).find(p => p.id === copyId);
  assert.deepEqual([copy.instructions, copy.instructionsRevision, copy.instructionsUpdatedAt, copy.threadId],
    ['PRIVATE SOP', 0, copy.updatedAt, null]);
  assert.equal((await h.rpc('memoryList', { assistantId: copyId })).blocks.length, 0);
  assert.equal((await h.rpc('inboxList', { assistantId: copyId, status: 'open' })).items.length, 0);
  h.threads.experimental_listCascade = async () => ({ threads: [{ threadId: h.root.id, cascadeThreadIds: [] }] });
  h.threads.archive = async () => { h.root.archivedAt = 100; return { archivedThreadIds: [h.root.id] }; };
  await h.rpc('setArchived', { id: assistantId, expectedThreadId: h.root.id, archived: true, confirmCascade: true });
  h.reload();
  for (const row of h.rows.filter(row => row.visibility === 'visible')) {
    const { requestId } = h.metadata.get(row.id);
    assert.deepEqual(await h.rpc('workGet', { requestId }), { state: 'linked', threadId: row.id, availability: 'active', canSpawnChild: true, resultItemId: null });
  }
});

test('work result writes collect changed cards, preserve repeats and reuse the existing launch', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(0, event);
  const requestId = randomUUID();
  const { threadId } = await h.rpc('workStart', { ...owner, requestId, itemId, expectedItemRevision: 0, request: composerRequest });
  const input = { ...owner, ...event, kind: 'work_result', source: 'work', key: requestId, workThreadId: threadId, workOutcome: 'done' };
  const collected = [];
  const write = (data, now) => writeInboxItem(h.db, data, now, item => collected.push(item));
  const { item: result } = write(input, 1);
  assert.equal(result.dedupeKey, 'work/' + requestId);
  assert.deepEqual(result.sourceRef, { kind: 'chat' });
  h.db.prepare('UPDATE assistant_work_launches SET result_item_id=? WHERE request_id=?').run(result.id, requestId);
  for (const lookup of [{ requestId }, { itemId }, { itemId: result.id }])
    assert.equal((await h.rpc('workGet', lookup)).resultItemId, result.id);
  const prepare = await h.rpc('workPrepare', { ...owner, itemId: result.id });
  assert.equal(prepare.existingThreadId, threadId);
  const reuse = await h.rpc('workStart', { ...owner, itemId: result.id, expectedItemRevision: 0,
    requestId: prepare.requestId, request: composerRequest });
  assert.equal(reuse.reused, true);
  assert.equal(reuse.threadId, threadId);
  assert.equal(h.threads.spawn.mock.callCount(), 1);

  const snoozed = await h.rpc('inboxSetState', { itemId: result.id, expectedRevision: 0, action: 'snooze', until: Date.now() + 60000 });
  assert.equal(write(input, 2).changed, false);
  assert.equal((await h.item(result.id)).status, 'snoozed');
  const changed = write({ ...input, workOutcome: 'blocked' }, 3).item;
  assert.equal(changed.revision, snoozed.revision + 1);
  assert.equal(changed.status, 'open');
  assert.equal(changed.snoozedUntil, null);
  assert.equal(changed.workOutcome, 'blocked');
  assert.deepEqual(await h.item(result.id), changed);
  assert.throws(() => write({ ...input, workThreadId: 'different' }, 4), { code: 'CONFLICT' });
  assert.deepEqual(collected, [result, changed]);
});

test('two clients, stale revision, committed submitting before SDK and repeated clicks', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const prepare = () => h.rpc('workPrepare', { ...owner, itemId });
  const send = draft => h.call('workStart', { ...owner, itemId, expectedItemRevision: draft.itemRevision,
    requestId: draft.requestId, request: composerRequest });
  const stale = await prepare();
  await h.tool(1, { ...proposal, objective: 'updated' });
  assert.equal((await send(stale)).code, 'CONFLICT');
  const [a,b] = await Promise.all([prepare(), prepare()]);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = h.threads.spawn;
  t.mock.method(h.threads, 'spawn', async args => {
    assert.equal(h.db.isTransaction, false);
    const row = h.db.prepare('SELECT state,request_hash FROM assistant_work_launches').get();
    assert.equal(row.state, 'submitting');
    assert.match(row.request_hash, /^[0-9a-f]{64}$/);
    entered.resolve();
    await release.promise;
    return original(args);
  });
  const launch = send(a);
  await entered.promise;
  try {
    assert.equal((await h.rpc('workGet', { itemId })).state, 'submitting');
    assert.equal((await send(a)).code, 'BUSY');
    assert.equal((await send(b)).code, 'BUSY');
  } finally { release.resolve(); }
  assert.equal((await launch).ok, true);
  assert.equal((await send(b)).data.reused, true);
  assert.equal(original.mock.callCount(), 1);
});

test('lost ACK survives reload, rejects false matches and reconciles an archived root beyond page one', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const { requestId, itemRevision } = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: itemRevision, requestId, request: composerRequest };
  let submitted;
  t.mock.method(h.threads, 'spawn', async args => { submitted = args; throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  const meta = submitted.pluginMetadata;
  const add = (id, patch, metadata) => {
    const row = makeThread(id, { archivedAt: 5, visibility: 'visible', ...patch });
    h.rows.push(row); h.metadata.set(id, metadata);
    return row;
  };
  for (const patch of [{ sourceAssistantId: second }, { inboxItemId: 'other' }, { requestId: randomUUID() }, { kind: 'work-thread' }])
    add('thr_' + randomUUID(), {}, { ...meta, ...patch });
  for (const patch of [{ projectId: 'proj_other' }, { originPluginId: null }, { sourceThreadId: h.root.id },
    { lifecycleOwnerThreadId: h.root.id }, { parentThreadId: h.root.id }]) add('thr_' + randomUUID(), patch, meta);
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'uncertain' });
  assert.equal((await h.call('workStart', { ...input, requestId: randomUUID() })).code, 'LAUNCH_UNCERTAIN');
  h.root.archivedAt = 1;
  assert.equal((await h.rpc('workPrepare', { ...owner, itemId })).itemRevision, itemRevision);
  for (let i = 0; i < 202; i++) add('thr_filler_' + i, {}, {});
  const real = add('thr_work', {}, meta), duplicate = add('thr_duplicate', {}, meta);
  assert.deepEqual(await h.rpc('workGet', { requestId }), { state: 'uncertain' });
  duplicate.deletedAt = 7;
  const linked = await h.rpc('workGet', { requestId });
  assert.deepEqual(linked, { state: 'linked', availability: 'archived', threadId: real.id, canSpawnChild: true, resultItemId: null });
  assert.equal((await h.item(itemId)).status, 'resolved');
  assert.equal((await h.item(itemId)).workThreadId, real.id);
  assert.equal((await h.rpc('workStart', input)).reused, true);
  real.deletedAt = 9;
  assert.equal((await h.rpc('workGet', { itemId })).availability, 'deleted');
  t.mock.method(h.threads, 'get', async () => { throw Error('offline'); });
  assert.equal((await h.rpc('workGet', { requestId })).availability, 'unavailable');
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('workRecover links a created thread, fails a proven-absent launch and unblocks relaunch', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  // Inside the grace window the reconcile still reports uncertain.
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'uncertain' });
  // The operator recovery proves absence and fails the launch without waiting 120s.
  assert.deepEqual(await h.rpc('workRecover', { itemId }), { state: 'failed' });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'failed');
  assert.ok(h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'failed' });
  h.threads.spawn.mock.restore();
  const relaunch = await h.rpc('workStart', { ...input, requestId: randomUUID(),
    expectedItemRevision: (await h.item(itemId)).revision });
  assert.equal(relaunch.reused, false);
  assert.equal((await h.rpc('workGet', { itemId })).state, 'linked');

  // A second lost ACK where BB did create the thread links after reload instead of failing.
  const created = makeThread('thr_created_after_ack', { visibility: 'visible' });
  const requestId = randomUUID();
  t.mock.method(h.threads, 'spawn', async args => {
    h.rows.push(created);
    h.metadata.set(created.id, args.pluginMetadata);
    throw Error('lost ACK');
  });
  assert.equal((await h.call('workStart', { ...owner, requestId, request: composerRequest })).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  assert.deepEqual(await h.rpc('workRecover', { requestId }),
    { state: 'linked', threadId: created.id, availability: 'active', canSpawnChild: true, resultItemId: null });
});

test('an absent manual launch auto-fails at the exact grace boundary and unblocks deleteProfile', async t => {
  let at = 1_000_000;
  const h = await setup(t, { observerOptions: { now: () => at } });
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'uncertain' });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(h.root.id, assistantId);
  h.root.archivedAt = 10;
  // While the launch is still submitting, deletion stays blocked.
  assert.equal((await h.call('deleteProfile', { id: assistantId, confirm: true })).code, 'LAUNCH_UNCERTAIN');
  // The injected clock drives the grace window: 119999 ms stays uncertain, exactly 120000 ms fails.
  at += 119_999;
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'uncertain' });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'submitting');
  at += 1;
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'failed' });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'failed');
  assert.ok(h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
  assert.equal((await h.call('deleteProfile', { id: assistantId, confirm: true })).ok, true);
});

test('an aborted recover never marks the launch failed even with confirmation', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  const unrelated = makeThread('thr_unrelated_abort', { visibility: 'visible' });
  h.rows.push(unrelated);
  const controller = new AbortController();
  let listCalls = 0, metadataCalls = 0;
  t.mock.method(h.threads, 'list', async args => {
    if (args.signal !== controller.signal) return [];
    listCalls += 1;
    controller.abort();
    return args.archived || args.offset ? [] : [unrelated];
  });
  t.mock.method(h.threads, 'experimental_listPluginMetadata', async args => {
    if (args.signal !== controller.signal) return { threads: [] };
    metadataCalls += 1;
    return { threads: [] };
  });
  const result = await h.call('workRecover', { itemId, confirm: true }, { kind: 'client' }, controller.signal);
  assert.notEqual(result.ok, true);
  assert.equal(listCalls > 0, true);
  assert.equal(metadataCalls, 1);
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'submitting');
  assert.ok(!h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
});

test('an already aborted recover stops before reconcile or failure', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  const controller = new AbortController();
  controller.abort();
  let listCalls = 0;
  t.mock.method(h.threads, 'list', async args => {
    if (args.signal !== controller.signal) return [];
    listCalls += 1;
    throw Error('reconcile must stop before scanning');
  });
  const result = await h.call('workRecover', { itemId, confirm: true }, { kind: 'client' }, controller.signal);
  assert.notEqual(result.ok, true);
  assert.equal(listCalls, 0);
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'submitting');
  assert.ok(!h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
});

test('a concurrent link wins over the failing update and recovery reports the actual state', async t => {
  let at = 1_000_000;
  const h = await setup(t, { observerOptions: { now: () => at } });
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  const created = makeThread('thr_linked_midflight', { visibility: 'visible' });
  h.rows.push(created);
  // Reconcile scans an empty BB while a concurrent request links the same launch row mid-flight.
  t.mock.method(h.threads, 'list', async () => {
    h.db.prepare("UPDATE assistant_work_launches SET state='linked',observe_state='linked',thread_id=?,updated_at=? WHERE request_id=?")
      .run(created.id, at, input.requestId);
    return [];
  });
  at += 200_000;
  assert.deepEqual(await h.rpc('workGet', { itemId }),
    { state: 'linked', threadId: created.id, availability: 'active', canSpawnChild: true, resultItemId: null });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'linked');
  assert.ok(!h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
});

test('a concurrent link wins over workRecover failing a fresh submitting row', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  t.mock.method(h.threads, 'spawn', async () => { throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  const created = makeThread('thr_linked_during_recover', { visibility: 'visible' });
  h.rows.push(created);
  let linkedMidflight = false;
  t.mock.method(h.threads, 'list', async () => {
    if (!linkedMidflight) {
      linkedMidflight = true;
      h.db.prepare("UPDATE assistant_work_launches SET state='linked',observe_state='linked',thread_id=?,updated_at=? WHERE request_id=?")
        .run(created.id, 2000, input.requestId);
    }
    return [];
  });
  assert.deepEqual(await h.rpc('workRecover', { itemId, confirm: true }),
    { state: 'linked', threadId: created.id, availability: 'active', canSpawnChild: true, resultItemId: null });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'linked');
  assert.ok(!h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
});

test('workRecover asks for confirmation when reconcile is ambiguous or unavailable', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, expectedItemRevision: draft.itemRevision, requestId: draft.requestId, request: composerRequest };
  let meta;
  t.mock.method(h.threads, 'spawn', async args => { meta = args.pluginMetadata; throw Error('lost ACK'); });
  assert.equal((await h.call('workStart', input)).code, 'LAUNCH_UNCERTAIN');
  h.reload();
  for (const id of ['thr_maybe_a', 'thr_maybe_b']) {
    h.rows.push(makeThread(id, { visibility: 'visible' }));
    h.metadata.set(id, meta);
  }
  // Two candidate threads make the reconcile ambiguous: explicit confirmation is required.
  assert.equal((await h.call('workRecover', { requestId: input.requestId })).code, 'LAUNCH_UNCERTAIN');
  assert.equal((await h.call('workRecover', { requestId: input.requestId, confirm: false })).code, 'LAUNCH_UNCERTAIN');
  // An SDK outage is unverifiable as well and also requires confirmation.
  const list = t.mock.method(h.threads, 'list', async () => { throw Error('offline'); });
  assert.equal((await h.call('workRecover', { itemId })).code, 'LAUNCH_UNCERTAIN');
  list.mock.restore();
  assert.deepEqual(await h.rpc('workRecover', { itemId, confirm: true }), { state: 'failed' });
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'failed');
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'failed' });
});

test('a stranded reservation can resume, unexpected spawn capabilities stay linked', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(0, event);
  const draft = await h.rpc('workPrepare', { ...owner, itemId });
  const input = { ...owner, itemId, requestId: draft.requestId, expectedItemRevision: 0, request: composerRequest };
  h.db.exec("CREATE TRIGGER stop_submission BEFORE UPDATE OF state ON assistant_work_launches WHEN new.state='submitting' BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.equal((await h.call('workStart', input)).ok, false);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  assert.equal(h.db.prepare('SELECT state FROM assistant_work_launches').get().state, 'reserved');
  h.db.exec('DROP TRIGGER stop_submission');
  h.reload();
  const original = h.threads.spawn;
  t.mock.method(h.threads, 'spawn', async args => Object.assign(await original(args), { canSpawnChild: false }));
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'ready' });
  const result = await h.rpc('workStart', input);
  assert.equal(result.canSpawnChild, false);
  assert.equal((await h.rpc('workStart', input)).reused, true);
  assert.equal(original.mock.callCount(), 1);
});

test('manual and suggested memory CRUD, protection, quotas, and CAS across two tabs', async t => {
  const h = await setup(t);
  const { blockId } = await h.tool(2, note);
  const blocks = async () => (await h.rpc('memoryList', owner)).blocks;
  const first = (await blocks())[0];
  assert.deepEqual([first.id, first.source, first.active, first.pinned, first.revision], [blockId,'assistant',false,false,0]);
  assert.equal((await h.tool(2, note)).revision, 0);
  for (const flag of ['active','pinned']) {
    h.db.exec('UPDATE assistant_memory_blocks SET ' + flag + '=1');
    assert.equal((await h.tool(2, note)).code, 'CONFLICT');
    h.db.exec('UPDATE assistant_memory_blocks SET ' + flag + '=0');
  }
  for (let i = 1; i < 16; i++) assert.ok((await h.tool(2, { ...note, key: String(i) })).blockId);
  assert.equal((await h.tool(2, { ...note, key: '17' })).code, 'LIMIT_REACHED');
  assert.equal((await h.tool(2, { ...note, title: 'Изменено' })).revision, 1);
  for (let i = 0; i < 16; i++) await h.rpc('memoryPut', { ...manual, key: 'user-' + i });
  assert.equal((await h.call('memoryPut', { ...manual, key: 'extra' })).code, 'LIMIT_REACHED');
  assert.equal((await h.tool(2, { ...note, key: 'user-1' })).code, 'CONFLICT');
  const edits = await Promise.all(['Первый','Второй'].map(title => h.call('memoryPut', {
    ...manual, title, active: false, pinned: true, blockId, expectedRevision: 1 })));
  assert.deepEqual(edits.map(r => r.ok ? r.data.source : r.code), ['user','CONFLICT']);
  assert.equal((await h.tool(2, note)).code, 'CONFLICT');
  const view = await h.rpc('memoryList', owner);
  assert.equal(view.blocks.length, 32);
  assert.equal(view.includedIds.includes(blockId), false);
  assert.equal((await h.call('memoryDelete', { ...owner, blockId, expectedRevision: 1 })).code, 'CONFLICT');
  assert.deepEqual(await h.rpc('memoryDelete', { ...owner, blockId, expectedRevision: 2 }), { deleted: true });
  assert.ok((await h.tool(2, note)).blockId);
  assert.equal((await blocks()).length, 32);
});

test('SOP CAS and exact serialized UTF-16 memory budget in configure and editor in EN and RU', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  for (const [locale, index] of [['en', 0], ['ru', 1]]) {
    const start = 100 + index * 1000;
    t.mock.timers.setTime(start);
    const h = await setup(t, { locale });
    const sop = '🚜'.repeat(1750);
    const [saved, conflict] = await Promise.all([sop, 'stale'].map(text => h.call('sopSave', { ...owner, text, expectedRevision: 0 })));
    assert.deepEqual(saved.data, { instructions: sop, revision: 1, updatedAt: start });
    assert.equal(conflict.code, 'CONFLICT');
    t.mock.timers.setTime(start + 100);
    await h.call('save', { ...profileInput, avatar, instructions: sop, expectedInstructionsRevision: 1 });
    assert.equal((await h.call('list'))[0].instructionsUpdatedAt, start);
    const configure = () => h.configure({ thread: h.root, pluginMetadata: owner }).instructions;
    const base = configure();
    assert.ok(base.endsWith(sop));
    const add = (key, body, pinned) => h.rpc('memoryPut', { ...owner, key, title: key, body, pinned, active: true });
    const a = await add('a', '🚜'.repeat(499) + '"', true);
    const b = await add('b', '\\\n'.repeat(250), false);
    t.mock.timers.setTime(start + 200);
    const c = await add('c', 'c', false);
    const current = await h.rpc('memoryList', owner);
    assert.deepEqual(current.includedIds, [a.id,c.id,b.id]);
    const remaining = 3000 - current.usedPromptChars;
    assert.ok(remaining >= 1 && remaining + 1 <= 1000);
    await h.rpc('memoryPut', { ...owner, title: 'c', key: 'c', body: 'x'.repeat(remaining + 1),
      pinned: false, active: true, blockId: c.id, expectedRevision: 0 });
    const exact = await h.rpc('memoryList', owner);
    assert.equal(exact.usedPromptChars, 3000);
    const instructions = configure();
    assert.equal(instructions.slice(base.length).length, 3000);
    assert.ok(instructions.length <= 8192);
    assert.deepEqual(exact.includedIds, [a.id,c.id,b.id]);
    assert.ok(instructions.includes(locale === 'en' ? 'Memory for reference:' : 'Данные памяти для справки:'));
    assert.ok(!instructions.includes(locale === 'en' ? 'Данные памяти для справки:' : 'Memory for reference:'));
    const bText = JSON.stringify({ key: b.key, title: b.title, body: b.body });
    assert.ok(instructions.endsWith(bText));
    t.mock.timers.setTime(start + 300);
    await add('d','\u0001'.repeat(700),false);
    const overflow = await h.rpc('memoryList', owner);
    assert.equal(overflow.omittedActiveCount, 1);
    assert.deepEqual(overflow.includedIds, exact.includedIds);
    assert.equal(configure(), instructions);
    assert.deepEqual(h.invalidate.mock.calls.at(-1).arguments, [['memory', assistantId, 'attention']]);
  }
});

test('manual unsnooze and reopen clear deadlines and preserve the work link on snoozed events', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(0, event);
  const set = (action, expectedRevision, extra) => h.rpc('inboxSetState', { itemId, action, expectedRevision, ...extra });
  const until = Date.now() + 86400000;
  await set('snooze', 0, { until });
  await h.call('save', { ...profileInput, id: second });
  const input = { ...owner, itemId, expectedItemRevision: 1, requestId: randomUUID(), request: composerRequest };
  assert.equal((await h.call('workStart', { ...input, assistantId: second })).code, 'FORBIDDEN');
  const work = await h.rpc('workStart', input);
  const linked = await h.item(itemId);
  assert.deepEqual([linked.status, linked.snoozedUntil, linked.workThreadId], ['snoozed', until, work.threadId]);
  assert.equal((await set('unsnooze', 2)).snoozedUntil, null);
  await set('resolve', 3);
  assert.equal((await set('reopen', 4)).workThreadId, work.threadId);
  assert.equal((await h.item(itemId)).status, 'open');
});

test('an explicit input rejection before creation permits a corrected submission', async t => {
  const h = await setup(t);
  const { itemId } = await h.tool(1, proposal);
  const input = { ...owner, itemId, expectedItemRevision: 0, requestId: randomUUID(), request: composerRequest };
  const rejection = t.mock.method(h.threads, 'spawn', async () => {
    throw Object.assign(Error('invalid request'), { code: 'invalid_input', status: 422 });
  });
  assert.equal((await h.call('workStart', input)).code, 'INVALID_CONFIG');
  assert.deepEqual(await h.rpc('workGet', { itemId }), { state: 'failed' });
  rejection.mock.restore();
  const retry = { ...input, requestId: randomUUID(), request: { ...composerRequest, model: 'corrected' } };
  assert.equal((await h.rpc('workStart', retry)).reused, false);
  assert.equal((await h.rpc('workGet', { itemId })).state, 'linked');
});

test('configure handles a legacy oversized name, escaped Unicode and tied memory timestamps', async t => {
  const h = await setup(t, { locale: 'ru' });
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const sop = '🧭'.repeat(1750);
  await h.rpc('sopSave', { ...owner, text: sop, expectedRevision: 0 });
  h.db.prepare('UPDATE assistant_profiles SET name=? WHERE id=?').run('\u0001'.repeat(2000), assistantId);
  const ids = [];
  for (const key of ['a','b','c']) ids.push((await h.rpc('memoryPut', { ...manual, key, body: '📎'.repeat(498) })).id);
  const view = await h.rpc('memoryList', owner);
  assert.deepEqual(view.includedIds, ids.sort().slice(0, 2));
  const prompt = h.configure({ thread: h.root, pluginMetadata: owner }).instructions;
  assert.ok(prompt.includes(sop));
  assert.ok(prompt.length <= 8192);
  assert.equal(view.usedPromptChars, prompt.length - prompt.indexOf(sop) - sop.length);
});

test('inboxBulkResolve closes only open non-urgent items and respects assistant filter', async t => {
  const h = await setup(t);
  await h.call('save', { ...profileInput, id: second, name: 'Second' });
  const write = (assistantId, key, importance = 'normal') => writeInboxItem(h.db, {
    assistantId, key, title: key, evidence: 'Evidence', source: 'watch', kind: 'event', importance,
  }, 100).item;
  const first = write(assistantId, 'bulk-first');
  const urgent = write(assistantId, 'bulk-urgent', 'urgent');
  const other = write(second, 'bulk-other');
  const resolved = write(assistantId, 'bulk-resolved');
  h.db.prepare("UPDATE assistant_inbox_items SET status='resolved' WHERE id=?").run(resolved.id);

  const legacy = await h.call('inboxBulkResolve', { assistantId, includeUrgent: false, limit: 200 });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.code, 'SELECTION_MISMATCH');
  assert.equal(legacy.reason, 'selection_required');
  assert.equal((await h.item(first.id)).status, 'open');

  const scoped = await h.rpc('inboxBulkResolve', { assistantId, includeUrgent: false,
    items: [{ itemId: first.id, expectedRevision: first.revision }] });
  assert.deepEqual(scoped, { resolvedCount: 1 });
  assert.equal((await h.item(first.id)).status, 'resolved');
  assert.equal((await h.item(urgent.id)).status, 'open');
  assert.equal((await h.item(other.id)).status, 'open');

  const rest = await h.rpc('inboxBulkResolve', { items: [{ itemId: other.id, expectedRevision: other.revision }] });
  assert.equal(rest.resolvedCount, 1);
  assert.equal((await h.item(other.id)).status, 'resolved');
  assert.equal((await h.item(urgent.id)).status, 'open');
  const empty = await h.call('inboxBulkResolve', {});
  assert.equal(empty.code, 'SELECTION_MISMATCH');
  assert.equal(empty.reason, 'selection_required');
});
