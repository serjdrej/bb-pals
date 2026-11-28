import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { assistantsRpc, handoffSourceTag } from '../rpc.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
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

test('menu eligibility observes each source tag including rows beyond the first 200', async t => {
  const rows = Array.from({ length: 201 }, (_, index) =>
    makeThread('thr_menu_' + index, { visibility: 'visible', originPluginId: null }));
  const h = harness(t, { rows });
  await flush();
  h.threads.list.mock.resetCalls();
  const keys = rows.map(row => row.id);
  const last = keys.at(-1);
  const result = await h.call('handoffMenuEligibility', { keys: [...keys, last] });
  assert.equal(Object.keys(result).length, 201);
  assert.equal(result[last], true);
  assert.deepEqual(h.threads.list.mock.calls.map(call => call.arguments[0].threadIds.length), [200, 1]);
  const tags = assistantsRpc.handoffMenuEligibility.keyTags(last, true);
  assert.deepEqual(tags, [handoffSourceTag(last)]);
  rows.at(-1).deletedAt = 100;
  await h.emit('thread.deleted', { thread: rows.at(-1) });
  assert.deepEqual(h.invalidate.mock.calls.at(-1).arguments, [tags]);
  assert.equal((await h.call('handoffMenuEligibility', { keys: [last] }))[last], false);
});

test('a malformed service claim cannot be used as an ordinary source', async t => {
  const h = await transferFixture(t);
  h.source.originPluginId = h.bb.pluginId;
  h.metadata.set(h.source.id, { assistantId: 123 });
  const { data } = await h.call('handoffEligibility', { threadIds: [h.source.id] });
  assert.equal(data.eligible[0].allowed, false);
  assert.equal((await h.prepare()).code, 'FORBIDDEN');
});

test('a historical imported profile awaiting binding cannot be read as an ordinary thread', async t => {
  const h = await transferFixture(t);
  await h.call('save', { ...profileInput, id: h.source.id });
  const { data } = await h.call('handoffEligibility', { threadIds: [h.source.id] });
  assert.equal(data.eligible[0].allowed, false);
  assert.equal((await h.prepare()).code, 'FORBIDDEN');
});

test('a source hidden while its content is being read cannot be delivered', async t => {
  const h = await transferFixture(t);
  const { ticket } = await h.ticket();
  h.threads.get.mock.mockImplementation(async ({ threadId }) => ({ ...h.rows.find(row => row.id === threadId) }));
  h.threads.output.mock.mockImplementationOnce(async () => {
    h.source.visibility = 'hidden';
    return { output: 'Последний ответ' };
  });
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'FORBIDDEN');
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('the compact tab cannot open a locally bound chat with a conflicting owner', async t => {
  const h = await transferFixture(t);
  for (const claim of [{ assistantId: 'asst_wrong' }, {}]) {
    h.metadata.set(h.root.id, claim);
    const [profile] = await h.call('list');
    assert.equal(profile.rootUnavailable, true);
    assert.equal((await h.prepare()).code, 'TARGET_CHANGED');
  }
});

test('unresolved imported profiles and competing historical roots are unavailable for first chat', async t => {
  const rows = [makeThread('thr_one'), makeThread('thr_two')];
  const h = harness(t, { rows, legacy: true, metadata: new Map(rows.map(row => [row.id, { assistantId }])) });
  await flush();
  await h.call('save', { ...profileInput, id: 'thr_missing_import' });
  const list = await h.call('list');
  assert.equal(list.length, 2);
  for (const profile of list) {
    assert.equal(profile.threadId, null);
    assert.equal(profile.rootUnavailable, true);
  }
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

const { input: _input, sendAt: _sendAt, ...execution } = composerRequest;

async function transferFixture(t, { first = false } = {}) {
  const source = makeThread('thr_source', { visibility: 'visible', originPluginId: null, title: 'Диагностика' });
  const root = makeThread('thr_recipient', { queuedWork: 'ready' });
  const rows = [source];
  const metadata = new Map();
  const projects = { get: t.mock.fn(async ({ projectId }) => ({ id: projectId, name: 'Мастерская' })) };
  const h = harness(t, { legacy: true, rows, metadata, locale: 'ru', sdk: { projects } });
  await flush();
  if (!first) {
    rows.push(root);
    metadata.set(root.id, { kind: 'assistant-root', assistantId });
    h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  }
  const thread = { kind: 'thread', threadId: source.id };
  const message = {
    id: 'message_4', threadId: source.id, role: 'user', messageSeq: 4, sourceSeqEnd: 9,
    text: 'Первая строка\r\nточный фрагмент\rдальше @thread:thr_fake',
  };
  h.threads.message.mock.mockImplementation(async ({ seq }) => ({ message: { ...message, messageSeq: seq } }));
  const messageSource = { kind: 'message', threadId: source.id, seq: 4, messageId: message.id };
  const prepare = (selector = thread) => h.call('handoffPrepare', { assistantId, source: selector });
  async function ticket(selector = thread) {
    const result = await prepare(selector);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  }
  const confirmation = (ticket, patch = {}) => ({
    ticket, requestId: randomUUID(), comment: 'Проверьте данные', kind: first ? 'first' : 'existing',
    ...(first && { execution }), ...patch,
  });
  return { ...h, root, source, rows, metadata, message, messageSource, prepare, ticket, confirmation };
}

test('handoff reads the exact steer seq and delivers only the confirmed selection with a UTF-16 thread mention', async t => {
  const h = await transferFixture(t);
  const { ticket, preview, destination } = await h.ticket({
    ...h.messageSource, selectedText: 'Первая строка\nточный фрагмент',
  });
  assert.deepEqual(h.threads.message.mock.calls[0].arguments[0], { threadId: h.source.id, seq: 4, before: 0, after: 0 });
  assert.deepEqual(destination, { kind: 'existing', rootThreadId: h.root.id });
  assert.equal(preview.kind, 'message');
  assert.equal(preview.seq, 4);
  assert.equal(preview.role, 'user');
  assert.equal(preview.projectName, 'Мастерская');
  assert.ok(preview.attachment.endsWith('Первая строка\nточный фрагмент'));
  assert.ok(!preview.attachment.includes('thr_fake'));
  assert.deepEqual(await h.call('handoffSend', h.confirmation(ticket, { comment: ' \u0085🛠️\u202e Проверьте\r\nстроку\u0000 ' })), {
    ok: true, data: { delivery: 'sent', threadId: h.root.id, messageSequence: 42 },
  });
  const [{ input: [input], mode, threadId }] = h.threads.send.mock.calls[0].arguments;
  assert.equal(mode, 'queue-if-active');
  assert.equal(threadId, h.root.id);
  const prefix = 'Поручение пользователя\n🛠️ Проверьте\nстроку\n\nИсточник\n';
  const token = '@thread:thr_source';
  assert.equal(input.text, prefix + token + ' (@thread:thr_source#msg=4)\n\n' + preview.attachment);
  assert.deepEqual(input.mentions, [{ start: prefix.length, end: prefix.length + token.length,
    resource: { kind: 'thread', label: preview.title, threadId: h.source.id, projectId: h.source.projectId } }]);
  assert.equal(input.text.slice(input.mentions[0].start, input.mentions[0].end), token);
  assert.notEqual(prefix.length, [...prefix].length);
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention')));
});

test('handoff previews the source before recipient selection using the same projection as confirmation', async t => {
  const h = await transferFixture(t);
  for (const source of [h.messageSource, { kind: 'thread', threadId: h.source.id }]) {
    const preview = await h.call('handoffPreview', { source });
    assert.equal(preview.ok, true);
    assert.equal(preview.data.kind, source.kind);
    assert.deepEqual(preview.data, (await h.ticket(source)).preview);
  }
  const mismatch = await h.call('handoffPreview', { source: { ...h.messageSource, selectedText: 'Нет такой подстроки' } });
  assert.equal(mismatch.code, 'SELECTION_MISMATCH');
  assert.equal(Object.hasOwn(mismatch, 'data'), false);
  assert.equal(h.threads.send.mock.calls.length, 0);
});

test('handoff detects selection mismatch and only previews the whole message on a separate request', async t => {
  const h = await transferFixture(t);
  const result = await h.prepare({ ...h.messageSource, selectedText: 'Нет такой подстроки' });
  assert.equal(result.code, 'SELECTION_MISMATCH');
  assert.equal(Object.hasOwn(result, 'data'), false);
  assert.equal(h.threads.send.mock.callCount(), 0);
  const { preview, ticket } = await h.ticket(h.messageSource);
  assert.ok(preview.attachment.endsWith('дальше @thread:thr_fake'));
  await h.call('handoffSend', h.confirmation(ticket));
  assert.equal(h.threads.send.mock.calls[0].arguments[0].input[0].mentions.length, 1);
});

test('handoff rejects missing and hidden rows and mismatched message identity or role', async t => {
  const h = await transferFixture(t);
  for (const patch of [{ id: 'replaced' }, { threadId: 'thr_wrong' }, { messageSeq: 9 }, { role: 'system' }]) {
    h.threads.message.mock.mockImplementation(async () => ({ message: { ...h.message, ...patch } }));
    assert.equal((await h.prepare(h.messageSource)).code, 'NOT_FOUND');
  }
  h.threads.message.mock.mockImplementation(async () => ({ message: h.message }));
  const { ticket } = await h.ticket(h.messageSource);
  h.threads.message.mock.mockImplementation(async () => { throw Object.assign(Error('context cleared'), { status: 404 }); });
  assert.equal((await h.prepare(h.messageSource)).code, 'NOT_FOUND');
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'NOT_FOUND');
  h.source.deletedAt = 0;
  assert.equal((await h.prepare()).code, 'NOT_FOUND');
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('handoff requires renewed confirmation for edited messages, including changes outside a selection', async t => {
  const h = await transferFixture(t);
  const selector = { ...h.messageSource, selectedText: 'точный фрагмент' };
  const { ticket } = await h.ticket(selector);
  h.message.text += ' (редакция)';
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'CONFLICT');
  const replacement = await h.ticket(selector);
  h.message.text = 'Удалили выделенную часть';
  assert.equal((await h.call('handoffSend', h.confirmation(replacement.ticket))).code, 'CONFLICT');
  const fresh = await h.ticket(h.messageSource);
  assert.ok(fresh.preview.attachment.endsWith(h.message.text));
  assert.equal((await h.call('handoffSend', h.confirmation(fresh.ticket))).data.delivery, 'sent');
  assert.equal(h.threads.send.mock.callCount(), 1);
});

test('handoff accepts a card with no final answer and rechecks changes to the final answer', async t => {
  const h = await transferFixture(t);
  h.threads.output.mock.mockImplementation(async () => ({ output: null }));
  const empty = await h.ticket();
  assert.equal(empty.preview.hasOutput, false);
  assert.ok(empty.preview.attachment.includes('Последний ответ пока отсутствует'));
  await h.call('handoffSend', h.confirmation(empty.ticket));
  h.threads.output.mock.mockImplementation(async () => ({ output: 'Готово' }));
  const current = await h.ticket();
  assert.equal(current.preview.hasOutput, true);
  assert.ok(current.preview.attachment.endsWith('Готово'));
  h.threads.output.mock.mockImplementation(async () => ({ output: 'Готово, повторно' }));
  assert.equal((await h.call('handoffSend', h.confirmation(current.ticket))).code, 'CONFLICT');
  assert.equal(h.threads.send.mock.callCount(), 1);
});

test('handoff sanitizes and truncates by code point with a visible marker and fits worst-case UTF-8', async t => {
  const h = await transferFixture(t);
  h.source.title = '\u202E🧰'.repeat(201);
  h.threads.output.mock.mockImplementation(async () => ({ output: 'строка\r\n\u0005\u009b\u2066\t' + '😀'.repeat(6001) }));
  const { ticket, preview } = await h.ticket();
  assert.equal(preview.truncated, true);
  assert.equal([...preview.title].length, 200);
  assert.match(preview.title, /\[усечено\]$/);
  assert.match(preview.attachment, /строка\n\t😀/u);
  assert.match(preview.attachment, /\[усечено\]$/);
  assert.doesNotMatch(preview.attachment, /[\r\x05\x9b\p{Bidi_Control}]/u);
  for (const comment of [' \r\n\u0000\u2066 ', '😀'.repeat(2001)]) {
    assert.equal((await h.call('handoffSend', h.confirmation(ticket, { comment }))).code, 'INVALID_COMMENT');
  }
  const success = await h.call('handoffSend', h.confirmation(ticket, { comment: '😀'.repeat(2000) }));
  assert.equal(success.ok, true);
  const sent = h.threads.send.mock.calls[0].arguments[0].input[0].text;
  assert.ok(sent.endsWith(preview.attachment));
  assert.ok(Buffer.byteLength(sent) <= 32 * 1024);
});

test('identical in-flight confirmations and saved queue receipts do not recheck or deliver twice', async t => {
  const h = await transferFixture(t);
  const { ticket } = await h.ticket();
  let release;
  h.threads.send.mock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const request = h.confirmation(ticket);
  const first = h.call('handoffSend', request);
  const doubleClick = h.call('handoffSend', { ...request, comment: '\r\n ' + request.comment });
  assert.equal((await h.call('handoffSend', { ...request, requestId: randomUUID() })).code, 'CONFLICT');
  assert.equal((await h.call('handoffSend', { ...request, comment: 'Другое поручение' })).code, 'CONFLICT');
  await flush();
  assert.equal(h.threads.send.mock.callCount(), 1);
  assert.equal(h.threads.send.mock.calls[0].arguments[0].mode, 'queue-if-active');
  release({ ok: true, delivery: 'queued', queuedMessage: { id: 'qm_1' } });
  const receipt = { ok: true, data: { delivery: 'queued', threadId: h.root.id, queuedMessageId: 'qm_1' } };
  assert.deepEqual(await Promise.all([first, doubleClick]), [receipt, receipt]);
  const reads = h.threads.get.mock.callCount();
  h.source.deletedAt = 0;
  assert.deepEqual(await h.call('handoffSend', request), receipt);
  assert.equal(h.threads.get.mock.callCount(), reads);
  assert.equal(h.threads.send.mock.callCount(), 1);
});

test('a lost send response is uncertain, redacts the payload and is never retried', async t => {
  const h = await transferFixture(t);
  const { ticket } = await h.ticket(h.messageSource);
  h.threads.send.mock.mockImplementation(async () => { throw Object.assign(Error('private comment and provider body'), { status: 504 }); });
  const request = h.confirmation(ticket, { comment: 'private comment' });
  const unknown = await h.call('handoffSend', request);
  assert.equal(unknown.code, 'LAUNCH_UNCERTAIN');
  assert.match(unknown.message, /проверьте чат помощника и его очередь/i);
  assert.doesNotMatch(unknown.message, /private/);
  assert.deepEqual(await h.call('handoffSend', request), unknown);
  h.reload();
  assert.equal((await h.call('handoffSend', request)).code, 'EXPIRED');
  assert.equal(h.threads.send.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(h.warn.mock.calls.map(call => call.arguments)), /private|точный фрагмент/);
});

test('first handoff supplies the only prompt to a hidden spawn and closes onboarding', async t => {
  const h = await transferFixture(t, { first: true });
  h.db.prepare("UPDATE assistant_profiles SET onboarding_state='offered', template_id='watch' WHERE id=?").run(assistantId);
  const { ticket, preview, destination } = await h.ticket();
  assert.deepEqual(destination, { kind: 'first', preferences: profileInput.preferences });
  const request = h.confirmation(ticket);
  const receipt = { ok: true, data: { delivery: 'started', threadId: 'thr_spawned' } };
  assert.deepEqual(await Promise.all([h.call('handoffSend', request), h.call('handoffSend', request)]), [receipt, receipt]);
  assert.equal(h.threads.send.mock.callCount(), 0);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
  const [{ title, visibility, pluginMetadata, input, ...actualExecution }] = h.threads.spawn.mock.calls[0].arguments;
  assert.equal(title, profileInput.name);
  assert.equal(visibility, 'hidden');
  assert.equal(pluginMetadata.kind, 'assistant-root');
  assert.equal(pluginMetadata.assistantId, assistantId);
  assert.ok(pluginMetadata.startNonce);
  assert.deepEqual(actualExecution, execution);
  assert.equal(input.length, 1);
  assert.ok(input[0].text.endsWith(preview.attachment));
  assert.equal(input[0].mentions[0].resource.threadId, h.source.id);
  const row = h.db.prepare('SELECT root_thread_id, root_start_nonce, onboarding_state FROM assistant_profiles WHERE id=?').get(assistantId);
  assert.deepEqual({ ...row }, { root_thread_id: 'thr_spawned', root_start_nonce: null, onboarding_state: 'closed' });
});

test('first handoff requires new confirmation when ordinary start wins the race for a root', async t => {
  const h = await transferFixture(t, { first: true });
  const { ticket } = await h.ticket();
  const { threadId } = await h.call('start', { id: assistantId, request: composerRequest });
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'TARGET_CHANGED');
  assert.equal(h.threads.send.mock.callCount(), 0);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
  const fresh = await h.ticket();
  assert.deepEqual(fresh.destination, { kind: 'existing', rootThreadId: threadId });
  const { execution: _execution, ...request } = h.confirmation(fresh.ticket, { kind: 'existing' });
  assert.equal((await h.call('handoffSend', request)).data.delivery, 'sent');
  assert.equal(h.threads.send.mock.callCount(), 1);
});

test('first handoff protects a lost spawn response, then reconciles the root without resending', async t => {
  const h = await transferFixture(t, { first: true });
  const spawn = h.threads.spawn;
  h.threads.spawn.mock.mockImplementationOnce(async ({ title, visibility, pluginMetadata, projectId }) => {
    const accepted = makeThread('thr_accepted', { title, visibility, projectId });
    h.rows.push(accepted);
    h.metadata.set(accepted.id, pluginMetadata);
    throw Error('lost response after spawn');
  });
  const { ticket } = await h.ticket();
  const request = h.confirmation(ticket);
  assert.equal((await h.call('handoffSend', request)).code, 'LAUNCH_UNCERTAIN');
  assert.equal((await h.call('handoffSend', request)).code, 'LAUNCH_UNCERTAIN');
  assert.ok(h.db.prepare('SELECT root_start_nonce FROM assistant_profiles WHERE id=?').get(assistantId).root_start_nonce);
  const [profile] = await h.call('list');
  assert.equal(profile.threadId, 'thr_accepted');
  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('a proven spawn rejection releases the nonce and allows a new preparation', async t => {
  const h = await transferFixture(t, { first: true });
  h.threads.spawn.mock.mockImplementationOnce(async () => { throw Object.assign(Error('rejected'), { status: 422, code: 'invalid_input' }); });
  const { ticket } = await h.ticket();
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'UNSUPPORTED');
  const fresh = await h.ticket();
  assert.equal(fresh.destination.kind, 'first');
  assert.equal((await h.call('handoffSend', h.confirmation(fresh.ticket))).data.delivery, 'started');
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('handoff refuses a root archived after preview or racing with the last root metadata read', async t => {
  const h = await transferFixture(t);
  const { ticket } = await h.ticket();
  h.root.archivedAt = 1;
  assert.equal((await h.call('handoffSend', h.confirmation(ticket))).code, 'FORBIDDEN');
  assert.equal((await h.prepare()).code, 'FORBIDDEN');
  h.root.archivedAt = null;
  const racing = await h.ticket();
  h.threads.experimental_listPluginMetadata.mock.mockImplementationOnce(async () => {
    h.root.archivedAt = 2;
    return { threads: [{ threadId: h.root.id, metadata: h.metadata.get(h.root.id) }] };
  });
  assert.equal((await h.call('handoffSend', h.confirmation(racing.ticket))).code, 'FORBIDDEN');
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('handoff prohibits service sources, self-handoff and invalid recipient bindings', async t => {
  const h = await transferFixture(t);
  const self = await h.prepare({ kind: 'thread', threadId: h.root.id });
  assert.equal(self.code, 'FORBIDDEN');
  let ticket = await h.ticket();
  for (const metadata of [{}, { kind: 'assistant-architect' }, { kind: 'work-thread' },
    { kind: 'assistant-root', assistantId: 'asst_wrong' }, { assistantId: 'asst_legacy_wrong' }]) {
    h.metadata.set(h.root.id, metadata);
    assert.equal((await h.prepare()).code, 'TARGET_CHANGED');
  }
  assert.equal((await h.call('handoffSend', h.confirmation(ticket.ticket))).code, 'TARGET_CHANGED');
  h.metadata.set(h.root.id, { kind: 'assistant-root', assistantId });
  h.root.originPluginId = 'other';
  assert.equal((await h.prepare()).code, 'TARGET_CHANGED');
  h.root.originPluginId = 'bb-pals';
  ticket = await h.ticket();
  h.source.visibility = 'hidden';
  assert.equal((await h.call('handoffSend', h.confirmation(ticket.ticket))).code, 'FORBIDDEN');
  h.source.visibility = 'visible';
  h.db.prepare('UPDATE assistant_profiles SET root_start_nonce=? WHERE id=?').run('pending', assistantId);
  assert.equal((await h.prepare()).code, 'TARGET_CHANGED');
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('an expired ticket stays live while in flight and a full ticket store refuses new previews', async t => {
  const h = await transferFixture(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const { ticket } = await h.ticket();
  let release;
  h.threads.send.mock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const request = h.confirmation(ticket);
  const first = h.call('handoffSend', request);
  await flush();
  t.mock.timers.tick(10 * 60_000 + 1);
  const same = h.call('handoffSend', request);
  assert.equal((await h.call('handoffSend', { ...request, requestId: randomUUID() })).code, 'CONFLICT');
  release({ ok: true, delivery: 'sent', messageSequence: null });
  assert.deepEqual(await first, await same);
  assert.equal(h.threads.send.mock.callCount(), 1);
  assert.equal((await h.call('handoffSend', request)).code, 'EXPIRED');
  const oldest = await h.ticket();
  for (let i = 1; i < 200; i++) await h.ticket();
  assert.equal((await h.prepare()).code, 'LIMIT_REACHED');
  h.threads.send.mock.mockImplementation(async () => ({ ok: true, delivery: 'sent', messageSequence: 42 }));
  assert.equal((await h.call('handoffSend', h.confirmation(oldest.ticket))).ok, true);
});

test('large selections exhaust the ticket byte budget before the count limit and expiry frees it', async t => {
  const h = await transferFixture(t);
  t.mock.timers.enable({ apis: ['Date'] });
  h.message.text = '😀'.repeat(6000);
  const source = { ...h.messageSource, selectedText: h.message.text };
  let count = 0;
  let result;
  while (count < 200 && (result = await h.prepare(source)).ok) count++;
  assert.ok(count > 0 && count < 200);
  assert.equal(result.code, 'LIMIT_REACHED');
  t.mock.timers.tick(10 * 60_000);
  assert.equal((await h.prepare(source)).ok, true);
});
