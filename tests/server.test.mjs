import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import plugin from '../server.ts';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';

const pluginId = 'bb-assistants';
const otherId = 'asst_86ad98cd-9d69-4553-9a85-062445b97bf7';
const v1 = `CREATE TABLE assistant_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;

function migrate(db, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, statement_hash TEXT NOT NULL)');
  const read = db.prepare('SELECT statement_hash FROM _bb_migrations WHERE id = ?');
  const record = db.prepare('INSERT INTO _bb_migrations (id, statement_hash) VALUES (?, ?)');
  db.exec('BEGIN');
  try {
    for (const [index, sql] of migrations.entries()) {
      const hash = createHash('sha256').update(sql).digest('hex');
      const applied = read.get(index);
      if (applied) {
        assert.equal(hash, applied.statement_hash, `Migration ${index} changed`);
      } else {
        db.exec(sql);
        record.run(index, hash);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function makeThread(id, patch = {}) {
  return {
    id, title: null, titleFallback: null, visibility: 'hidden', originPluginId: pluginId,
    createdAt: 100, updatedAt: 200, archivedAt: null, deletedAt: null,
    parentThreadId: null, sourceThreadId: null, ...patch,
  };
}

function harness(t, { rows = [], metadata = new Map(), legacy = false, importedId = '' } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (legacy) {
    migrate(db, [v1]);
    db.prepare('INSERT INTO assistant_profiles VALUES (?, ?, ?, ?, ?)')
      .run(profileInput.id, profileInput.name, profileInput.instructions, JSON.stringify(profileInput.preferences), 123);
  }

  const invalidate = t.mock.fn();
  const warn = t.mock.fn();
  let handlers;
  let contract;
  let configure;
  let onSettingsChange;
  const threads = {
    list: t.mock.fn(async ({ archived = false, originPluginId, threadIds, includeHidden, offset = 0, limit = 200 }) => rows
      .filter(row => row.deletedAt === null && (row.archivedAt !== null) === archived
        && (includeHidden || row.visibility !== 'hidden')
        && (!originPluginId || row.originPluginId === originPluginId)
        && (!threadIds || threadIds.includes(row.id)))
      .slice(offset, offset + limit)),
    experimental_listPluginMetadata: t.mock.fn(async ({ threadIds }) => {
      assert.ok(threadIds.length > 0 && threadIds.length <= 200);
      return { threads: threadIds.filter(id => metadata.has(id)).map(threadId => ({ threadId, metadata: metadata.get(threadId) })) };
    }),
    spawn: t.mock.fn(async ({ title, visibility, pluginMetadata }) => {
      const thread = makeThread('thr_spawned', { title, visibility });
      rows.push(thread);
      metadata.set(thread.id, pluginMetadata);
      return thread;
    }),
    update: t.mock.fn(async ({ threadId, title }) => {
      const thread = rows.find(row => row.id === threadId);
      assert.ok(thread);
      thread.title = title;
      return thread;
    }),
  };
  // Minimal BbPluginApi mock. SQLite and RPC validation run against the real implementations.
  const bb = {
    pluginId,
    log: { warn },
    settings: { define: () => ({
      get: async () => ({ threadId: importedId }),
      onChange: callback => { onSettingsChange = callback; },
    }) },
    storage: { database: () => db, migrate },
    sdk: { threads },
    agents: { configure: callback => { configure = callback; } },
    rpc: {
      register(schema, methods) { contract = schema; handlers = methods; },
      experimental_invalidate: invalidate,
    },
  };
  plugin(bb);
  return {
    db, threads, invalidate, warn,
    reload: () => plugin(bb),
    async call(method, input = {}) {
      const result = await handlers[method](contract[method].input.parse(input));
      return contract[method].output.parse(result);
    },
    configure: context => configure(context),
    importThread(id) { importedId = id; onSettingsChange(); },
  };
}

test('migration v1 → v2 preserves the existing profile and is safe to reload', async t => {
  const { call, db, reload } = harness(t, { legacy: true });
  const expected = [{ ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 123 }];
  assert.deepEqual(await call('list'), expected);
  assert.deepEqual({ ...db.prepare('SELECT * FROM assistant_profiles').get() }, {
    id: assistantId, name: profileInput.name, instructions: profileInput.instructions,
    preferences_json: JSON.stringify(profileInput.preferences), created_at: 123, avatar_json: null, updated_at: null,
  });
  reload();
  assert.deepEqual(await call('list'), expected);
  assert.equal(db.prepare('SELECT count(*) AS count FROM _bb_migrations').get().count, 2);
});

test('list treats malformed or unsupported avatar JSON as null', async t => {
  const { call, db } = harness(t, { legacy: true });
  const write = db.prepare('UPDATE assistant_profiles SET avatar_json = ? WHERE id = ?');
  for (const json of ['{', '{"v":2,"kind":"initials","color":"blue"}', '{"v":1,"kind":"unknown"}', 'false']) {
    write.run(json, assistantId);
    const [profile] = await call('list');
    assert.deepEqual(profile, { ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 123 });
  }
});

test('save creates a draft, then updates its fields and timestamp', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { call, db, invalidate } = harness(t);
  assert.deepEqual(await call('save', profileInput), { id: assistantId });
  assert.deepEqual(await call('list'), [{ ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 1000 }]);

  t.mock.timers.setTime(2000);
  const edited = { ...profileInput, name: 'Release Watch', instructions: 'Only stable releases.', avatar };
  await call('save', edited);
  assert.deepEqual(await call('list'), [{ ...edited, threadId: null, archived: false, updatedAt: 2000 }]);
  const stored = db.prepare('SELECT created_at, updated_at, avatar_json FROM assistant_profiles').get();
  assert.equal(stored.created_at, 1000);
  assert.equal(stored.updated_at, 2000);
  assert.deepEqual(JSON.parse(stored.avatar_json), avatar);

  await call('save', { ...edited, avatar: null });
  assert.equal((await call('list'))[0].avatar, null);
  await call('save', edited);
  await call('save', { ...profileInput, name: edited.name, instructions: edited.instructions });
  assert.equal((await call('list'))[0].avatar, null);
  assert.equal(invalidate.mock.callCount(), 5);
});

test('save renames a linked thread only when the profile name changes', async t => {
  const thread = makeThread('thr_linked', { title: profileInput.name });
  const { call, threads } = harness(t, { rows: [thread], metadata: new Map([[thread.id, { assistantId }]]) });
  await call('save', profileInput);
  await call('save', { ...profileInput, avatar });
  assert.equal(threads.update.mock.callCount(), 0);
  await call('save', { ...profileInput, name: 'Release Watch', avatar });
  assert.equal(thread.title, 'Release Watch');
  assert.deepEqual(threads.update.mock.calls[0].arguments, [{ threadId: thread.id, title: 'Release Watch' }]);
});

test('save keeps the profile and releases the operation lock when thread rename fails', async t => {
  const thread = makeThread('thr_linked');
  const { call, threads, warn } = harness(t, { rows: [thread], metadata: new Map([[thread.id, { assistantId }]]) });
  await call('save', profileInput);
  t.mock.method(threads, 'update', async () => { throw new Error('offline'); });
  assert.deepEqual(await call('save', { ...profileInput, name: 'Release Watch', avatar }), { id: assistantId });
  const [profile] = await call('list');
  assert.equal(profile.name, 'Release Watch');
  assert.deepEqual(profile.avatar, avatar);
  assert.match(warn.mock.calls[0].arguments[0], /offline/);
  await call('save', { ...profileInput, name: 'Release Watch', avatar: null });
});

test('discardDraft deletes only unlinked drafts and rejects thr_ IDs', async t => {
  const thread = makeThread('thr_linked');
  const { call } = harness(t, { rows: [thread], metadata: new Map([[thread.id, { assistantId: otherId }]]) });
  await call('save', profileInput);
  await call('save', { ...profileInput, id: otherId });
  await call('save', { ...profileInput, id: 'thr_legacy' });
  assert.deepEqual(await call('discardDraft', { id: assistantId }), { discarded: true });
  assert.deepEqual(await call('discardDraft', { id: assistantId }), { discarded: false });
  await assert.rejects(call('discardDraft', { id: 'thr_legacy' }), /У помощника есть чат/);
  await assert.rejects(call('discardDraft', { id: otherId }), /У помощника есть чат/);
  assert.deepEqual(new Set((await call('list')).map(row => row.id)), new Set([otherId, 'thr_legacy']));
});

test('start creates a hidden attributed chat, and a repeated call returns that chat', async t => {
  const { call, threads } = harness(t);
  const start = { id: assistantId, request: composerRequest };
  await assert.rejects(call('start', start), /Профиль помощника не найден/);
  await call('save', profileInput);
  assert.deepEqual(await call('start', start), { threadId: 'thr_spawned' });
  assert.deepEqual(await call('start', start), { threadId: 'thr_spawned' });
  assert.equal(threads.spawn.mock.callCount(), 1);
  assert.deepEqual(threads.spawn.mock.calls[0].arguments, [{
    ...composerRequest, title: profileInput.name, visibility: 'hidden', pluginMetadata: { assistantId },
  }]);
});

test('operations blocks parallel save, discard and start for the same assistant', async t => {
  const { call, threads } = harness(t);
  await call('save', profileInput);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const spawn = threads.spawn;
  t.mock.method(threads, 'spawn', async args => {
    entered.resolve();
    await release.promise;
    return spawn(args);
  });
  const start = { id: assistantId, request: composerRequest };
  const pending = call('start', start);
  try {
    await entered.promise;
    await assert.rejects(call('save', { ...profileInput, name: 'Concurrent edit' }), /Подождите/);
    await assert.rejects(call('discardDraft', { id: assistantId }), /уже открывает чат/);
    await assert.rejects(call('start', start), /уже открывает чат/);
    await call('save', { ...profileInput, id: otherId });
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(spawn.mock.callCount(), 1);
  await call('save', { ...profileInput, avatar });
});

test('list imports the configured hidden chat, paginates, and skips children and forks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const active = makeThread('thr_active', { updatedAt: 1600 });
  const archived = makeThread('thr_archived', { archivedAt: 600, updatedAt: 800 });
  const imported = makeThread('thr_external', { originPluginId: null, titleFallback: 'Legacy Watch', archivedAt: 150 });
  const child = makeThread('thr_child', { parentThreadId: active.id });
  const fork = makeThread('thr_fork', { sourceThreadId: active.id });
  const filler = Array.from({ length: 198 }, (_, i) => makeThread(`thr_child_${i}`, { parentThreadId: active.id }));
  const { call, threads, importThread, invalidate } = harness(t, {
    rows: [child, fork, ...filler, active, archived, imported],
    metadata: new Map([[active.id, { assistantId }], [archived.id, { assistantId: otherId }]]),
    importedId: '  thr_external  ',
  });
  await call('save', profileInput);
  await call('save', { ...profileInput, id: otherId });
  const profiles = new Map((await call('list')).map(row => [row.id, row]));
  assert.equal(profiles.size, 3);
  assert.deepEqual(profiles.get(assistantId), { ...profileInput, threadId: active.id, archived: false, avatar: null, updatedAt: 1600 });
  assert.deepEqual(profiles.get(otherId), { ...profileInput, id: otherId, threadId: archived.id, archived: true, avatar: null, updatedAt: 1000 });
  assert.deepEqual(profiles.get(imported.id), {
    id: imported.id, name: 'Legacy Watch', instructions: '', preferences: profileInput.preferences,
    threadId: imported.id, archived: true, avatar: null, updatedAt: 200,
  });
  assert.deepEqual(threads.list.mock.calls.map(call => call.arguments[0]).filter(args => args.originPluginId && !args.archived)
    .map(({ limit, offset, includeHidden }) => ({ limit, offset, includeHidden })), [
    { limit: 200, offset: 0, includeHidden: true }, { limit: 200, offset: 200, includeHidden: true },
  ]);
  assert.deepEqual(threads.experimental_listPluginMetadata.mock.calls.map(call => call.arguments[0].threadIds.length), [200, 1, 1]);

  for (const id of [child.id, fork.id]) {
    importThread(id);
    assert.equal((await call('list')).some(row => row.id === id), false);
  }
  assert.equal(invalidate.mock.callCount(), 4);
});

test('configuring an owned chat retains its single metadata-linked profile', async t => {
  const thread = makeThread('thr_owned');
  const { call } = harness(t, {
    rows: [thread], importedId: thread.id, metadata: new Map([[thread.id, { assistantId }]]),
  });
  await call('save', profileInput);
  assert.deepEqual((await call('list')).map(p => [p.id, p.threadId]), [[assistantId, thread.id]]);
});

test('renaming imported bb Watch preserves null and legacy avatar variants', async t => {
  const thread = makeThread('thr_watch', { originPluginId: null });
  const { call } = harness(t, { rows: [thread], importedId: thread.id });
  await call('list');
  for (const avatar of [null, { v: 1, kind: 'icon', icon: 'Bot', color: 'brass' },
    { v: 1, kind: 'initials', color: 'lagoon' }]) {
    await call('save', { ...profileInput, id: thread.id, avatar });
    const [profile] = await call('list');
    await call('save', { ...profile, name: 'Новое имя' });
    assert.deepEqual((await call('list'))[0].avatar, avatar);
    assert.equal(thread.title, 'Новое имя');
  }
});

test('agents.configure injects current profile instructions for owned and imported roots only', async t => {
  const thread = makeThread('thr_linked');
  const imported = makeThread('thr_external', { originPluginId: null, title: 'Legacy Watch' });
  const { call, configure } = harness(t, {
    rows: [thread, imported], importedId: imported.id, metadata: new Map([[thread.id, { assistantId }]]),
  });
  await call('save', { ...profileInput, name: 'Release "Watch"' });
  await call('list');
  const config = { thread, pluginMetadata: { assistantId } };
  assert.deepEqual(configure(config), {
    tools: [], skills: [], instructions: 'Твоё имя — "Release \\"Watch\\"".\n\n' + profileInput.instructions,
  });
  assert.deepEqual(configure({ thread: imported, pluginMetadata: {} }), {
    tools: [], skills: [], instructions: 'Твоё имя — "Legacy Watch".',
  });
  for (const patch of [{ parentThreadId: thread.id }, { sourceThreadId: thread.id }]) {
    assert.deepEqual(configure({ ...config, thread: { ...thread, ...patch } }), { tools: [], skills: [] });
  }
  assert.deepEqual(configure({ thread, pluginMetadata: {} }), { tools: [], skills: [] });
});
