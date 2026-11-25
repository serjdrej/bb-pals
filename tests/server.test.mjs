import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automaticAvatar, resolveAvatarDisplay } from '../avatars.ts';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const otherId = 'asst_86ad98cd-9d69-4553-9a85-062445b97bf7';

const initialSop = { instructionsRevision: 0, instructionsUpdatedAt: null };

test('v3 migration preserves the imported bb Watch binding, preferences and draft across reload', async t => {
  const id = 'thr_7bedxqe6rb';
  const prefs = { ...profileInput.preferences, hostId: 'host_pilot' };
  const h = harness(t, {
    rows: [makeThread(id, { originPluginId: null, archivedAt: 500 })],
    initV3(db) {
      const insert = db.prepare('INSERT INTO assistant_profiles VALUES (?,?,?,?,?,?,?,?,?,?)');
      insert.run(id, 'bb Watch', 'pilot', JSON.stringify(prefs), 123, JSON.stringify(avatar), 456,
        'proj_nuwmz6hgd4', 'auto_3izl3lqt7t4', 7);
      insert.run(otherId, 'Draft', '', JSON.stringify(prefs), 124, null, null, null, null, 0);
    },
  });
  const expected = [
    { id, name: 'bb Watch', instructions: 'pilot', preferences: prefs, avatar, updatedAt: 456,
      ...initialSop, threadId: id, archived: true },
    { id: otherId, name: 'Draft', instructions: '', preferences: prefs, avatar: null, updatedAt: 124,
      ...initialSop, threadId: null, archived: false },
  ];
  assert.deepEqual(await h.call('list'), expected);
  h.reload();
  assert.deepEqual(await h.call('list'), expected);
  const watch = h.db.prepare('SELECT root_thread_id,watch_automation_id,watch_project_id,watch_revision FROM assistant_profiles WHERE id=?');
  await h.call('save', { ...expected[0], expectedInstructionsRevision: 0 });
  assert.deepEqual({ ...watch.get(id) }, { root_thread_id: id, watch_automation_id: 'auto_3izl3lqt7t4',
    watch_project_id: 'proj_nuwmz6hgd4', watch_revision: 7 });
});

test('save checks SOP revision atomically, including unchanged text and legacy writers', async t => {
  const h = harness(t, { legacy: true });
  const input = { ...profileInput, avatar, name: 'Changed name', preferences: { ...profileInput.preferences, hostId: 'host_a' } };
  await h.call('save', { ...input, expectedInstructionsRevision: 0 });
  assert.equal((await h.call('list'))[0].instructionsUpdatedAt, null);
  const writes = await Promise.allSettled(['first', 'second'].map(instructions =>
    h.call('save', { ...input, instructions, expectedInstructionsRevision: 0 })));
  assert.deepEqual(writes.map(r => r.status), ['fulfilled', 'rejected']);
  assert.equal(writes[1].reason.code, 'CONFLICT');
  const [saved] = await h.call('list');
  assert.equal(saved.instructionsRevision, 1);
  assert.equal(saved.instructionsUpdatedAt, saved.updatedAt);
  await assert.rejects(h.call('save', { ...input, instructions: 'first', name: 'Stale', expectedInstructionsRevision: 0 }),
    { code: 'CONFLICT' });
  assert.deepEqual((await h.call('list'))[0], saved);
  await h.call('save', { ...input, instructions: 'first', avatar: null });
  assert.equal((await h.call('list'))[0].instructionsUpdatedAt, saved.instructionsUpdatedAt);
  await h.call('save', { ...input, instructions: '' });
  assert.equal((await h.call('list'))[0].instructionsRevision, 2);
});

test('discardDraft cascades through all four tables and rolls back the whole deletion on failure', async t => {
  const { db, call } = harness(t, { legacy: true });
  const tables = ['assistant_profiles', 'assistant_inbox_items', 'assistant_work_launches', 'assistant_memory_blocks', 'assistant_watch_receipts'];
  const counts = () => tables.map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  db.prepare(`INSERT INTO assistant_inbox_items VALUES
    ('item',?,'watch','event','k','title','fact','{}',NULL,'normal','open',NULL,NULL,1,1,1,0)`).run(assistantId);
  db.prepare("INSERT INTO assistant_work_launches VALUES ('req',?,'item','work-thread','proj_a','hash','reserved',NULL,1,1)").run(assistantId);
  db.prepare("INSERT INTO assistant_memory_blocks VALUES ('block',?,'k','title','body','user',1,1,1,1,0)").run(assistantId);
  db.prepare("INSERT INTO assistant_watch_receipts VALUES ('batch','hash',?,1)").run(assistantId);
  db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON assistant_memory_blocks BEGIN SELECT RAISE(ABORT,'busy'); END");
  await assert.rejects(call('discardDraft', { id: assistantId }), /busy/);
  assert.deepEqual(counts(), [1,1,1,1,1]);
  db.exec('DROP TRIGGER reject_delete');
  assert.deepEqual(await call('discardDraft', { id: assistantId }), { discarded: true });
  assert.deepEqual(counts(), [0,0,0,0,0]);
});

test('v4 indexes scope dedupe by profile and keep a single active launch per item', async t => {
  const { db, call } = harness(t, { legacy: true });
  await call('save', { ...profileInput, id: otherId });
  const item = db.prepare(`INSERT INTO assistant_inbox_items VALUES
    (?,?,'watch','event','same','title','fact','{}',NULL,'normal',?,?,?,1,1,1,0)`);
  item.run('a', assistantId, 'open', null, 'thr_work');
  assert.throws(() => item.run('b', assistantId, 'open', null, null), /UNIQUE/);
  assert.throws(() => item.run('b', otherId, 'open', null, 'thr_work'), /UNIQUE/);
  assert.throws(() => item.run('b', otherId, 'snoozed', null, null), /CHECK/);
  item.run('b', otherId, 'snoozed', 200, null);

  const launch = db.prepare(`INSERT INTO assistant_work_launches VALUES
    (?,?,?,'work-thread','proj_a','hash',?,?,1,1)`);
  launch.run('old', assistantId, 'a', 'failed', null);
  launch.run('current', assistantId, 'a', 'reserved', null);
  for (const state of ['reserved', 'submitting', 'linked'])
    assert.throws(() => launch.run('repeat', assistantId, 'a', state, null), /UNIQUE/);
  db.exec("UPDATE assistant_work_launches SET state='linked',thread_id='thr_work' WHERE request_id='current'");
  assert.throws(() => launch.run('another', otherId, 'b', 'linked', 'thr_work'), /UNIQUE/);
  const block = db.prepare("INSERT INTO assistant_memory_blocks VALUES (?,?,'k','t','b','user',1,0,1,1,0)");
  block.run('first', assistantId);
  assert.throws(() => block.run('repeat', assistantId), /UNIQUE/);
  block.run('second', otherId);
});

test('migration v1 → v4 preserves the existing profile and is safe to reload', async t => {
  const { call, db, reload } = harness(t, { legacy: true });
  const expected = [{ ...profileInput, ...initialSop, threadId: null, avatar: null, archived: false, updatedAt: 123 }];
  assert.deepEqual(await call('list'), expected);
  assert.deepEqual({ ...db.prepare('SELECT * FROM assistant_profiles').get() }, {
    id: assistantId, name: profileInput.name, instructions: profileInput.instructions,
    preferences_json: JSON.stringify(profileInput.preferences), watch_project_id: null, watch_automation_id: null, watch_revision: 0,
    created_at: 123, avatar_json: null, updated_at: null,
    root_thread_id: null, root_start_nonce: null, instructions_revision: 0, instructions_updated_at: null,
  });
  reload();
  assert.deepEqual(await call('list'), expected);
  const hashes = db.prepare('SELECT statement_hash FROM _bb_migrations ORDER BY id').all().map(r => r.statement_hash);
  assert.equal(hashes.length, 4);
  assert.deepEqual(hashes.slice(0, 3), [
    '532bcc7f9b0a3bccb9e6c5cdd18db24e31041ceb1edfc3e925a3b0b93a656de6',
    '1ea8019e701716bca4907a3cc5ce4a30357fa1bb2e818d876771e9e00c54e968',
    '2c38e821433f0c3d7c36d66a3bd5db66d223a7a2f7c6907035fd3c5a182dc356',
  ]);
});

test('list treats malformed or unsupported avatar JSON as null', async t => {
  const { call, db } = harness(t, { legacy: true });
  const write = db.prepare('UPDATE assistant_profiles SET avatar_json = ? WHERE id = ?');
  for (const json of ['{', '{"v":2,"kind":"initials","color":"blue"}', '{"v":1,"kind":"unknown"}', 'false']) {
    write.run(json, assistantId);
    const [profile] = await call('list');
    assert.deepEqual(profile, { ...profileInput, ...initialSop, threadId: null, avatar: null, archived: false, updatedAt: 123 });
  }
});

test('save creates a draft, then updates its fields and timestamp', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { call, db, invalidate } = harness(t);
  assert.deepEqual(await call('save', profileInput), { id: assistantId });
  assert.deepEqual(await call('list'), [{ ...profileInput, instructionsRevision: 0, instructionsUpdatedAt: 1000, threadId: null, avatar: null, archived: false, updatedAt: 1000 }]);

  t.mock.timers.setTime(2000);
  const edited = { ...profileInput, name: 'Release Watch', instructions: 'Only stable releases.', avatar };
  await call('save', edited);
  assert.deepEqual(await call('list'), [{ ...edited, instructionsRevision: 1, instructionsUpdatedAt: 2000, threadId: null, archived: false, updatedAt: 2000 }]);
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
  const { startNonce } = threads.spawn.mock.calls[0].arguments[0].pluginMetadata;
  assert.match(startNonce, /^[a-f0-9-]{36}$/);
  assert.deepEqual(threads.spawn.mock.calls[0].arguments, [{
    ...composerRequest, title: profileInput.name, visibility: 'hidden', pluginMetadata: { assistantId, kind: 'assistant-root', startNonce },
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
  assert.deepEqual(profiles.get(assistantId), { ...profileInput, instructionsRevision: 0, instructionsUpdatedAt: 1000, threadId: active.id, archived: false, avatar: null, updatedAt: 1600 });
  assert.deepEqual(profiles.get(otherId), { ...profileInput, instructionsRevision: 0, instructionsUpdatedAt: 1000, id: otherId, threadId: archived.id, archived: true, avatar: null, updatedAt: 1000 });
  assert.deepEqual(profiles.get(imported.id), {
    id: imported.id, name: 'Legacy Watch', instructions: '', preferences: profileInput.preferences,
    ...initialSop, threadId: imported.id, archived: true, avatar: null, updatedAt: 200,
  });
  assert.deepEqual(threads.list.mock.calls.map(call => call.arguments[0]).filter(args => args.originPluginId && !args.archived)
    .map(({ limit, offset, includeHidden }) => ({ limit, offset, includeHidden })), [
    { limit: 200, offset: 0, includeHidden: true }, { limit: 200, offset: 200, includeHidden: true },
  ]);
  assert.deepEqual(threads.experimental_listPluginMetadata.mock.calls.map(call => call.arguments[0].threadIds.length), [200, 1, 1, 1]);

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
    tools: ['bb_assistants_inbox_upsert', 'bb_assistants_propose_thread', 'bb_assistants_memory_suggest'], skills: [], instructions: 'Твоё имя — "Release \\"Watch\\"".\n\n' + profileInput.instructions,
  });
  assert.deepEqual(configure({ thread: imported, pluginMetadata: {} }), {
    tools: ['bb_assistants_inbox_upsert', 'bb_assistants_propose_thread', 'bb_assistants_memory_suggest'], skills: [], instructions: 'Твоё имя — "Legacy Watch".',
  });
  for (const patch of [{ parentThreadId: thread.id }, { sourceThreadId: thread.id }]) {
    assert.deepEqual(configure({ ...config, thread: { ...thread, ...patch } }), { tools: [], skills: [] });
  }
  assert.deepEqual(configure({ thread, pluginMetadata: {} }), configure(config));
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
