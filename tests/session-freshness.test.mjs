import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { autonomyToolNames as tools, rootToolNames } from '../work-roles.ts';
import { assistantId, composerRequest } from './fixtures.mjs';
import { autonomyFixture, flush } from './server-fixture.mjs';

async function fixture(t, options) {
  const h = await autonomyFixture(t, options);
  const { root } = h;
  root.status = 'idle';
  h.threads.stop = t.mock.fn(async () => ({ ok: true }));
  h.threads.clearContext = t.mock.fn(async () => ({ ok: true }));
  return { ...h, status: () => h.rpc('sessionStatus', { assistantId }),
    configureRoot: () => h.configure({ thread: root, pluginMetadata: h.metadata.get(root.id) }),
    async active() { root.status = 'active'; await h.emit('thread.active', { thread: root }); },
    async idle() { root.status = 'idle'; await h.emit('thread.idle', { thread: root, lastAssistantText: null }); },
    async edit(text) {
      const { instructions_revision: expectedRevision } = h.db.prepare('SELECT instructions_revision FROM assistant_profiles').get();
      return h.rpc('sopSave', { assistantId, text, expectedRevision });
    },
    apply: expectedDigest =>
      h.call('sessionApply', { assistantId, requestId: randomUUID(), expectedDigest, mode: 'clear', confirm: true }),
  };
}

const digest = ({ instructions, skills, tools }, autonomyLevel) =>
  createHash('sha256').update(JSON.stringify({ autonomyLevel, instructions, skills, tools, v: 1 })).digest('hex');

test('root digest is the configured SOP, ordered memory and exact tool set at every autonomy level', async t => {
  const h = await fixture(t);
  assert.deepEqual([(await h.status()).status, (await h.status()).confirmedDigest], ['unknown', null]);
  await h.edit('Утверждённый SOP');
  assert.equal((await h.status()).status, 'stale');
  const mem = h.db.prepare(`INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision)
    VALUES (?,?,?,?,?,'user',?,?,1,?,0)`);
  for (const [id, pinned, at, active] of [['c', 0, 900, 1], ['b', 1, 500, 1], ['a', 1, 500, 1], ['d', 1, 700, 1],
    ['z', 0, 300, 0], ['e', 0, 1, 1]])
    mem.run(id, assistantId, 'memory-' + id, id, id === 'z' ? 'inactive memory' : id.repeat(750), pinned, active, at);
  for (const level of ['L0', 'L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    const wanted = await h.status();
    const cfg = h.configureRoot();
    assert.equal(digest(cfg, level), wanted.desiredDigest);
    assert.equal(wanted.omittedActiveCount, 2);
    assert.match(cfg.instructions, /Утверждённый SOP[\s\S]*memory-d[\s\S]*memory-a[\s\S]*memory-b/);
    assert.doesNotMatch(cfg.instructions, /inactive memory|memory-c|memory-e/);
    assert.deepEqual(cfg.tools, [...rootToolNames.filter(name => level !== 'L0' || name !== rootToolNames[1]), tools.status,
      ...(level >= 'L2' ? [tools.launch] : [])]);
    assert.equal((await h.status()).preparedDigest, wanted.desiredDigest);
    await h.active();
    assert.equal((await h.status()).status, 'stale');
    await h.idle();
  }
  const changed = await h.rpc('memoryPut', { assistantId, blockId: 'a', expectedRevision: 0, key: 'memory-a', title: 'a',
    body: 'Обновлённая память', pinned: true, active: true });
  assert.equal(changed.revision, 1);
  assert.equal((await h.status()).status, 'stale');
  h.configureRoot();
  await h.active();
  await h.idle();
  const policy = { assistantId, expectedRevision: 0, requestId: randomUUID(), level: 'L1',
    dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true, allowedTellThreads: [] };
  await h.rpc('autonomySave', policy);
  assert.equal((await h.status()).status, 'stale');
});

test('the first configured turn of a new root confirms freshness', async t => {
  const h = await fixture(t);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=NULL WHERE id=?').run(assistantId);
  h.rows.splice(h.rows.indexOf(h.root), 1);
  const { threadId } = await h.call('start', { id: assistantId, request: composerRequest });
  const thread = h.rows.find(row => row.id === threadId);
  const before = await h.status();
  assert.deepEqual([before.status, before.confirmedDigest], ['unknown', null]);
  h.configure({ thread, pluginMetadata: h.metadata.get(thread.id) });
  await h.emit('thread.active', { thread });
  const fresh = await h.status();
  assert.deepEqual([fresh.status, fresh.confirmedDigest, fresh.canRelease, fresh.presumedByIdleReaper],
    ['fresh', before.desiredDigest, false, false]);
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, 'thread_start');
});

test('release is rejected and a normal configure leaves an existing root stale', async t => {
  const h = await fixture(t, { locale: 'ru' });
  assert.ok((await h.apply((await h.status()).desiredDigest)).ok);
  h.configureRoot();
  await h.active();
  await h.idle();
  await h.edit('Новый SOP');
  const before = await h.status();
  const input = { assistantId, expectedDigest: before.desiredDigest, mode: 'release', requestId: randomUUID() };
  const rejected = await h.call('sessionApply', input);
  assert.equal(rejected.code, 'INVALID_CONFIG');
  assert.equal(rejected.message, 'На текущей версии BB обновление настроек требует сброса контекста.');
  assert.equal(h.threads.stop.mock.callCount(), 0);
  assert.equal(h.threads.clearContext.mock.callCount(), 1);
  assert.equal(h.db.prepare('SELECT pending_apply_at FROM assistant_root_sessions').get().pending_apply_at, null);
  assert.deepEqual(await h.status(), before);

  h.advance(5);
  h.configureRoot();
  await h.active();
  await h.idle();
  const stale = await h.status();
  assert.deepEqual([stale.status, stale.confirmedDigest, stale.canRelease, stale.presumedByIdleReaper],
    ['stale', before.confirmedDigest, false, false]);
  assert.equal(stale.preparedDigest, before.desiredDigest);
});

test('a completed turn without configure after clear falls back to stale', async t => {
  const h = await fixture(t);
  h.configureRoot();
  await h.active();
  await h.idle();
  await h.edit('Изменение SOP');
  const { desiredDigest } = await h.status();
  assert.ok((await h.apply(desiredDigest)).ok);
  await h.active();
  assert.equal((await h.status()).status, 'applying');
  await h.idle();
  const session = await h.status();
  assert.equal(session.status, 'stale');
  assert.equal(session.canClear, true);
  assert.equal(h.db.prepare('SELECT pending_apply_at FROM assistant_root_sessions').get().pending_apply_at, null);
});

test('apply blocks a busy root, an occupied queue, an open interaction and pending L3 approval', async t => {
  const h = await fixture(t, { level: 'L3' });
  const before = await h.status();
  for (const patch of [{ status: 'active' }, { status: 'error' }, { queuedWork: 'waiting' },
    { queuedMessageCount: 1 }, { hasPendingInteraction: true },
    ...Object.keys(h.root.activity).map(key => ({ activity: { ...h.root.activity, [key]: 1 } }))]) {
    const previous = { ...h.root };
    Object.assign(h.root, patch);
    const status = await h.status();
    assert.equal(status.canClear, false);
    assert.ok(status.blockedReason);
    const failure = await h.apply(before.desiredDigest);
    assert.equal(failure.code, 'BUSY');
    Object.assign(h.root, previous);
  }
  const launched = await h.invokeTool(tools.launch, h.task);
  const thread = h.rows.find(row => row.id === launched.threadId);
  await h.invokeTool(tools.claim, { ticket: h.launchRow(launched.decisionId).claim_ticket }, thread);
  let formOpen = false;
  h.bb.ui.requestInput.mock.mockImplementation((_input, { signal }) => new Promise(resolve => {
    formOpen = true;
    signal.addEventListener('abort', () => resolve({ outcome: 'cancelled', reason: 'request-aborted' }), { once: true });
  }));
  const work = h.invokeTool(tools.approval, { kind: 'file_edit', title: 'Правка', plan: ['Проверить diff'], risk: 'Локальная' }, thread);
  for (let i = 0; !formOpen && i < 30; i++) await flush();
  assert.ok(formOpen);
  assert.equal((await h.status()).canClear, false);
  assert.equal((await h.apply(before.desiredDigest)).code, 'BUSY');
  assert.equal(h.threads.clearContext.mock.callCount(), 0);
  h.dispose();
  await work;
});

test('clear requires explicit confirmation and can be confirmed by idle when active preceded configure', async t => {
  const h = await fixture(t);
  const { desiredDigest } = await h.status();
  assert.equal((await h.call('sessionApply', { assistantId, expectedDigest: desiredDigest,
    mode: 'clear', requestId: randomUUID() })).code, 'INVALID_CONFIG');
  assert.equal(h.threads.clearContext.mock.callCount(), 0);
  const result = await h.apply(desiredDigest);
  assert.deepEqual(result, { ok: true, data: { mode: 'clear', status: 'applying' } });
  assert.equal(h.threads.clearContext.mock.calls[0].arguments[0].threadId, h.root.id);
  await h.active();
  h.configureRoot();
  await h.idle();
  assert.equal((await h.status()).status, 'fresh');
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, 'clear');
});

test('clear waits for configure and active, and replays the same request without clearing twice', async t => {
  const h = await fixture(t);
  h.configureRoot();
  await h.active();
  await h.idle();
  await h.edit('Новый SOP');
  const { desiredDigest } = await h.status();
  h.configureRoot();
  const input = { assistantId, expectedDigest: desiredDigest, mode: 'clear', confirm: true, requestId: randomUUID() };
  const [accepted, replay] = await Promise.all([h.rpc('sessionApply', input), h.rpc('sessionApply', input)]);
  assert.deepEqual(accepted, { status: 'applying', mode: 'clear' });
  assert.deepEqual(replay, accepted);
  assert.equal((await h.status()).status, 'applying');
  assert.equal(h.threads.clearContext.mock.calls[0].arguments[0].threadId, h.root.id);
  await h.idle();
  assert.equal((await h.status()).status, 'applying');
  h.configureRoot();
  assert.equal((await h.status()).status, 'applying');
  await h.active();
  const fresh = await h.status();
  assert.deepEqual([fresh.status, fresh.confirmedDigest], ['fresh', desiredDigest]);
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, 'clear');
  assert.deepEqual(await h.rpc('sessionApply', input), accepted);
  assert.equal(h.threads.clearContext.mock.callCount(), 1);
  assert.equal(h.threads.stop.mock.callCount(), 0);
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('configure and active before an unacknowledged clear cannot confirm freshness', async t => {
  const h = await fixture(t);
  h.configureRoot();
  await h.active();
  await h.idle();
  await h.edit('Новый SOP');
  const { desiredDigest } = await h.status();
  h.threads.clearContext.mock.mockImplementation(async () => {
    h.configureRoot();
    await h.active();
    await h.idle();
    return { ok: false };
  });
  assert.equal((await h.apply(desiredDigest)).code, 'UNAVAILABLE');
  assert.equal((await h.status()).status, 'stale');
});

test('idle reaper timeout does not confirm a new SOP or read the idle timeout setting', async t => {
  const h = await fixture(t);
  const config = t.mock.method(h.sdk.system, 'config', async () => ({ generalSettings: { idleProviderSessionTimeoutMinutes: 5 } }));
  assert.ok((await h.apply((await h.status()).desiredDigest)).ok);
  h.configureRoot();
  await h.active();
  h.advance(61_000);
  await h.idle();
  await h.edit('Правка во время простоя');
  h.advance(5 * 60_000 + 1);
  assert.equal((await h.status()).status, 'stale');
  h.configureRoot();
  await h.active();
  await h.idle();
  const stale = await h.status();
  assert.deepEqual([stale.status, stale.presumedByIdleReaper], ['stale', false]);
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, 'clear');
  assert.equal(config.mock.callCount(), 0);
});

for (const confirmation of ['release', 'idle_reaper']) {
  test(`a stored ${confirmation} confirmation from 0.6.0 is stale`, async t => {
    const h = await fixture(t);
    const { desiredDigest } = await h.status();
    h.db.prepare(`UPDATE assistant_root_sessions SET confirmed_digest=?,confirmed_by=?,last_active_at=?,status='fresh'`)
      .run(desiredDigest, confirmation, h.now());
    const status = await h.status();
    assert.deepEqual([status.status, status.confirmedDigest, status.canClear, status.presumedByIdleReaper], ['stale', null, true, false]);
  });
}

test('a legacy pending release stays stale and can be replaced by clear', async t => {
  const h = await fixture(t);
  const { desiredDigest } = await h.status();
  h.db.prepare("UPDATE assistant_root_sessions SET pending_apply_at=?,last_applied_mode='release',status='applying'").run(h.now());
  h.configureRoot();
  await h.active();
  await h.idle();
  const status = await h.status();
  assert.deepEqual([status.status, status.confirmedDigest, status.canClear], ['stale', null, true]);
  assert.ok((await h.apply(desiredDigest)).ok);
  h.configureRoot();
  await h.active();
  assert.equal((await h.status()).status, 'fresh');
});

test('a concurrent SOP edit invalidates the expected digest before any SDK mutation', async t => {
  const h = await fixture(t);
  const previous = await h.status();
  let release, reached;
  const paused = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { reached = resolve; });
  const list = h.threads.list;
  h.threads.list = async input => {
    if (input.threadIds?.includes(h.root.id)) { reached(); await paused; }
    return list(input);
  };
  const request = h.apply(previous.desiredDigest);
  await reading;
  await h.edit('Параллельная правка');
  release();
  assert.equal((await request).code, 'CONFLICT');
  assert.equal(h.threads.clearContext.mock.callCount(), 0);
  assert.equal((await h.status()).status, 'stale');
});

test('a historical root with an old session stays unknown until clear is confirmed', async t => {
  const h = await fixture(t);
  h.db.exec('DELETE FROM assistant_root_sessions');
  assert.equal(h.configureRoot().tools.includes(tools.status), true);
  await h.active();
  await h.idle();
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, null);
  const current = await h.status();
  assert.deepEqual([current.status, current.canClear], ['unknown', true]);
  assert.ok((await h.apply(current.desiredDigest)).ok);
  h.configureRoot();
  await h.active();
  assert.equal((await h.status()).status, 'fresh');
  assert.equal(h.db.prepare('SELECT confirmed_by FROM assistant_root_sessions').get().confirmed_by, 'clear');
});

async function startedFreshRoot(t, options) {
  const h = await fixture(t, options);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=NULL WHERE id=?').run(assistantId);
  h.rows.splice(h.rows.indexOf(h.root), 1);
  const { threadId } = await h.call('start', { id: assistantId, request: composerRequest });
  const thread = h.rows.find(row => row.id === threadId);
  h.configure({ thread, pluginMetadata: h.metadata.get(thread.id) });
  thread.status = 'active';
  await h.emit('thread.active', { thread });
  return h;
}

test('emergency pause does not strand a fresh session', async t => {
  const h = await startedFreshRoot(t);
  const before = await h.status();
  assert.equal(before.status, 'fresh');
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  const paused = await h.status();
  assert.equal(paused.status, 'fresh');
  assert.equal(paused.desiredDigest, before.desiredDigest);
  assert.equal(paused.confirmedDigest, before.confirmedDigest);
});

test('a soft protocol upgrade keeps a content-matching session fresh and advances its digest', async t => {
  const h = await startedFreshRoot(t);
  const before = await h.status();
  assert.equal(before.status, 'fresh');
  assert.ok(before.confirmedDigest);
  // Simulate a plugin upgrade whose internal tool wrapper changed the digest while
  // instructions and autonomy level stayed the same.
  h.db.prepare('UPDATE assistant_root_sessions SET confirmed_digest=?,desired_digest=? WHERE assistant_id=?')
    .run('legacy-plugin-digest', 'legacy-plugin-digest', assistantId);
  const upgraded = await h.status();
  assert.equal(upgraded.status, 'fresh');
  assert.equal(upgraded.confirmedDigest, before.desiredDigest);
  const row = h.db.prepare('SELECT content_digest,confirmed_digest FROM assistant_root_sessions WHERE assistant_id=?').get(assistantId);
  assert.equal(row.confirmed_digest, before.desiredDigest);
  assert.ok(row.content_digest);
});

test('an SOP edit still strands a session that carries a content digest', async t => {
  const h = await startedFreshRoot(t);
  assert.equal((await h.status()).status, 'fresh');
  await h.edit('Обновлённый SOP');
  assert.equal((await h.status()).status, 'stale');
});

test('a pre-upgrade fresh session backfills its missing content digest', async t => {
  const h = await startedFreshRoot(t);
  const before = await h.status();
  assert.equal(before.status, 'fresh');
  const { root_thread_id: rootThreadId, autonomy_level: level } = h.db
    .prepare('SELECT root_thread_id,autonomy_level FROM assistant_profiles WHERE id=?').get(assistantId);
  const thread = h.rows.find(row => row.id === rootThreadId);
  // The backfill must persist the content digest of the same configuration that
  // produced desiredDigest, not just any non-null value.
  const cfg = h.configure({ thread, pluginMetadata: h.metadata.get(thread.id) });
  const content = createHash('sha256')
    .update(JSON.stringify({ autonomyLevel: level, instructions: cfg.instructions })).digest('hex');
  h.db.prepare("UPDATE assistant_root_sessions SET content_digest=NULL,desired_digest='stale_old',status='stale' WHERE assistant_id=?").run(assistantId);
  const upgraded = await h.status();
  assert.equal(upgraded.status, 'fresh');
  const row = h.db.prepare('SELECT content_digest,desired_digest,status FROM assistant_root_sessions WHERE assistant_id=?')
    .get(assistantId);
  assert.equal(row.desired_digest, before.desiredDigest);
  assert.equal(row.content_digest, content);
  assert.equal(row.status, 'fresh');
});
