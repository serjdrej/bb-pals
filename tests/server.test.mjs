import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automaticAvatar, resolveAvatarDisplay } from '../avatars.ts';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const otherId = 'asst_86ad98cd-9d69-4553-9a85-062445b97bf7';

test('migration v1 → v3 preserves the existing profile and is safe to reload', async t => {
  const { call, db, reload } = harness(t, { legacy: true });
  const expected = [{ ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 123 }];
  assert.deepEqual(await call('list'), expected);
  assert.deepEqual({ ...db.prepare('SELECT * FROM assistant_profiles').get() }, {
    id: assistantId, name: profileInput.name, instructions: profileInput.instructions,
    preferences_json: JSON.stringify(profileInput.preferences), watch_project_id: null, watch_automation_id: null, watch_revision: 0,
    created_at: 123, avatar_json: null, updated_at: null,
  });
  reload();
  assert.deepEqual(await call('list'), expected);
  assert.equal(db.prepare('SELECT count(*) AS count FROM _bb_migrations').get().count, 3);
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
  assert.deepEqual((await call('list'))[0].avatar, avatar);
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


test('v2 imported, linked and draft rows survive migration, repeated import and legacy saves', async t => {
  const ids = ['thr_import', assistantId, otherId];
  const old = [null, avatar, { v: 1, kind: 'icon', icon: 'Bot', color: 'jade' }];
  const rows = [makeThread(ids[0], { originPluginId: null }), makeThread('thr_owned')];
  const h = harness(t, {
    importedId: ids[0],
    rows,
    metadata: new Map([['thr_owned', { assistantId }]]),
    initV2(db) {
      const insert = db.prepare('INSERT INTO assistant_profiles VALUES (?,?,?,?,?,?,?)');
      ids.forEach((id, i) =>
        insert.run(
          id,
          id,
          'old',
          JSON.stringify(profileInput.preferences),
          i + 1,
          old[i] && JSON.stringify(old[i]),
          50 + i,
        ),
      );
    },
  });
  const before = await h.call('list');
  assert.deepEqual(
    before.map(p => [p.id, p.threadId, p.avatar]),
    [
      [ids[0], ids[0], null],
      [assistantId, 'thr_owned', avatar],
      [otherId, null, old[2]],
    ],
  );
  h.reload();
  assert.deepEqual(await h.call('list'), before);
  const read = h.db.prepare(
    'SELECT watch_project_id, watch_automation_id, watch_revision, created_at FROM assistant_profiles WHERE id=?',
  );
  assert.deepEqual(
    { ...read.get(ids[0]) },
    { watch_project_id: null, watch_automation_id: null, watch_revision: 0, created_at: 1 },
  );
  h.db
    .prepare(
      "UPDATE assistant_profiles SET watch_project_id='proj_p',watch_automation_id='auto_a',watch_revision=3 WHERE id=?",
    )
    .run(ids[0]);
  const bound = read.get(ids[0]);
  await h.call('save', { ...profileInput, id: ids[0], avatar });
  await h.call('save', { ...profileInput, id: ids[0] });
  assert.deepEqual((await h.call('list'))[0].avatar, avatar);
  assert.deepEqual(read.get(ids[0]), bound);
});

for (const [kind, avatar] of [
  ['active', null],
  ['archived', { v: 1, kind: 'preset', presetId: 'unknown', color: 'rose' }],
  ['imported', { v: 1, kind: 'icon', icon: 'Bot', color: 'iris' }],
  ['emoji', { v: 1, kind: 'emoji', emoji: '🔭', color: 'jade' }],
  ['initials', { v: 1, kind: 'initials', color: 'brass' }],
  ['explicit', automaticAvatar(otherId)],
])
  test('clone saved profile: ' + kind, async t => {
    const thread = makeThread('thr_source', { archivedAt: kind === 'archived' ? 100 : null });
    const id = kind === 'imported' ? thread.id : assistantId;
    const h = harness(t, {
      rows: [thread],
      importedId: thread.id,
      metadata: kind === 'imported' ? new Map() : new Map([[thread.id, { assistantId }]]),
    });
    await h.call('list');
    const preferences = {
      projectId: 'proj_x',
      hostId: 'host_x',
      model: { providerId: 'test', model: 'x', reasoningLevel: 'high' },
    };
    await h.call('save', { ...profileInput, id, avatar, preferences });
    h.db
      .prepare(
        "UPDATE assistant_profiles SET watch_project_id='proj_x', watch_automation_id='auto_x', watch_revision=7 WHERE id=?",
      )
      .run(id);
    const source = (await h.call('list'))[0];
    assert.deepEqual(await h.call('cloneProfile', { id, draftId: otherId }), { ok: true, data: { id: otherId } });
    assert.equal((await h.call('cloneProfile', { id, draftId: otherId })).code, 'CONFLICT');
    assert.equal((await h.call('cloneProfile', { id: otherId, draftId: otherId })).code, 'CONFLICT');
    const [original, copy] = await h.call('list');
    assert.deepEqual(original, source);
    assert.deepEqual(
      [copy.id, copy.name, copy.instructions, copy.preferences, copy.threadId, copy.archived],
      [otherId, source.name, source.instructions, preferences, null, false],
    );
    if (avatar?.kind === 'initials') assert.deepEqual(copy.avatar, avatar);
    else assert.deepEqual(resolveAvatarDisplay(otherId, copy.avatar), resolveAvatarDisplay(id, avatar));
    assert.equal((await h.call('watchGet', { id: otherId })).data.state, 'unbound');
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await h.call('start', { id: otherId, request: composerRequest }), {
        threadId: 'thr_spawned',
      });
    assert.equal(h.threads.spawn.mock.callCount(), 1);
  });

test('archive resolves hidden root, previews visible descendants, returns actual cascade and restores only root', async t => {
  const thread = makeThread('thr_import', { originPluginId: null });
  const h = harness(t, { rows: [thread], importedId: thread.id });
  const id = thread.id;
  const cascadeArgs = { threadIds: [id], action: 'archive' };
  h.threads.experimental_listCascade = t.mock.fn(async args => {
    assert.deepEqual(args, cascadeArgs);
    return { threads: [{ threadId: id, cascadeThreadIds: ['thr_child'] }] };
  });
  const affected = [id, 'thr_child', 'thr_hidden'];
  h.threads.archive = t.mock.fn(async args => {
    assert.deepEqual(args, { threadId: id });
    thread.archivedAt = 200;
    return { ok: true, archivedThreadIds: affected };
  });
  h.threads.unarchive = t.mock.fn(async args => {
    assert.deepEqual(args, { threadId: id });
    thread.archivedAt = null;
    return { ok: true };
  });
  assert.deepEqual((await h.call('archivePreview', { id })).data, {
    threadId: id,
    archived: false,
    visibleDependentCount: 1,
    watch: 'unbound',
  });
  const input = { id, expectedThreadId: id, confirmCascade: true, archived: true };
  assert.equal((await h.call('setArchived', { ...input, confirmCascade: false })).code, 'CONFLICT');
  assert.equal((await h.call('setArchived', { ...input, expectedThreadId: 'thr_stale' })).code, 'TARGET_CHANGED');
  assert.deepEqual((await h.call('setArchived', input)).data, { id, archived: true, affectedThreadIds: affected });
  assert.deepEqual((await h.call('setArchived', input)).data.affectedThreadIds, []);
  assert.equal(h.threads.archive.mock.callCount(), 1);
  assert.deepEqual((await h.call('setArchived', { ...input, archived: false })).data, {
    id,
    archived: false,
    affectedThreadIds: [id],
  });
  assert.equal(h.threads.unarchive.mock.callCount(), 1);
  thread.archivedAt = 500;
  assert.deepEqual((await h.call('setArchived', input)).data.affectedThreadIds, []);
  thread.archivedAt = null;
  h.threads.experimental_listCascade = async () => {
    throw Error('private SDK details');
  };
  assert.equal((await h.call('archivePreview', { id })).code, 'INTERNAL');
  assert.equal((await h.call('setArchived', input)).code, 'INTERNAL');
  assert.equal(h.threads.archive.mock.callCount(), 1);
});
