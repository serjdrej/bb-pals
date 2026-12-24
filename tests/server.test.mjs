import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { automaticAvatar, resolveAvatarDisplay } from '../avatars.ts';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';
import { flush, harness, makeThread, migrate } from './server-fixture.mjs';
import { storageMigrations } from '../storage-migrations.ts';
import { autonomyToolNames, rootToolNames } from '../work-roles.ts';
import { fingerprint } from '../routine-service.ts';

const otherId = 'asst_86ad98cd-9d69-4553-9a85-062445b97bf7';

function scriptExecution(env) {
  return { mode: 'script', script: 'echo ok', timeoutMs: 120000,
    workingDirectory: { type: 'automation-storage' }, ...(env ? { env } : {}) };
}

function agentExecution(targetThreadId, environment = { type: 'reuse', environmentId: 'env_root' }) {
  return { mode: 'agent', prompt: 'Review', providerId: 'codex', model: 'test-model', reasoningLevel: 'medium',
    permissionMode: 'auto', ...(targetThreadId ? { targetThreadId } : {}), environment };
}

function archivedRoot() {
  return makeThread('thr_archived_root', { archivedAt: 1, environmentId: 'env_root' });
}

function automationRecord(id, projectId = 'proj_test', patch = {}) {
  return {
    name: id, enabled: true,
    trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
    execution: scriptExecution(), origin: 'app', createdByThreadId: null,
    nextRunAt: null, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
    lastError: null, createdAt: 1, updatedAt: 1,
    ...patch, id, projectId,
  };
}

const initialSop = { instructionsRevision: 0, instructionsUpdatedAt: null };
const initialProfile = { profileRevision: 0, templateId: null, onboardingState: 'none' };

test('server registers @Pals and mirrors the root archive lifecycle for mentions', async t => {
  const root = makeThread('thr_mention', { originPluginId: null, archivedAt: 500 });
  const h = harness(t, { rows: [root], importedId: root.id });
  assert.equal(h.bb.ui.registerMentionProvider.mock.callCount(), 1);
  assert.deepEqual({ id: h.mention.id, label: h.mention.label, triggers: h.mention.triggers },
    { id: 'pals', label: 'Pals', triggers: ['@'] });
  const search = () => h.mention.search({ trigger: '@', query: '', projectId: null, threadId: null });
  assert.deepEqual(search(), []);
  await h.call('list');
  assert.deepEqual(search(), []);
  const todayInvalidations = () => h.invalidate.mock.calls
    .filter(call => call.arguments[0].includes('today')).length;
  h.invalidate.mock.resetCalls();
  root.archivedAt = null;
  await h.emit('thread.unarchived', { thread: root });
  assert.deepEqual(search().map(item => item.id), [root.id]);
  assert.equal(todayInvalidations(), 1);
  root.archivedAt = 600;
  await h.emit('thread.archived', { thread: root });
  assert.deepEqual(search(), []);
  assert.equal(todayInvalidations(), 2);
  root.archivedAt = null;
  await h.emit('thread.unarchived', { thread: root });
  assert.equal(todayInvalidations(), 3);
  root.deletedAt = 700;
  await h.emit('thread.deleted', { thread: root });
  assert.deepEqual(search(), []);
  assert.equal(todayInvalidations(), 4);
});

test('v3 migration preserves the imported bb Watch binding, preferences and draft across reload', async t => {
  const id = 'thr_example';
  const prefs = { ...profileInput.preferences, hostId: 'host_pilot' };
  const h = harness(t, {
    rows: [makeThread(id, { originPluginId: null, archivedAt: 500 })],
    initV3(db) {
      const insert = db.prepare('INSERT INTO assistant_profiles VALUES (?,?,?,?,?,?,?,?,?,?)');
      insert.run(id, 'bb Watch', 'pilot', JSON.stringify(prefs), 123, JSON.stringify(avatar), 456,
        'proj_example', 'auto_example', 7);
      insert.run(otherId, 'Draft', '', JSON.stringify(prefs), 124, null, null, null, null, 0);
    },
  });
  const expected = [
    { id, name: 'bb Watch', instructions: 'pilot', preferences: prefs, avatar, updatedAt: 456,
      ...initialSop, ...initialProfile, threadId: id, rootProjectId: 'proj_test', archived: true },
    { id: otherId, name: 'Draft', instructions: '', preferences: prefs, avatar: null, updatedAt: 124,
      ...initialSop, ...initialProfile, threadId: null, archived: false },
  ];
  assert.deepEqual(await h.call('list'), expected);
  h.reload();
  assert.deepEqual(await h.call('list'), expected);
  const watch = h.db.prepare('SELECT root_thread_id,watch_automation_id,watch_project_id,watch_revision FROM assistant_profiles WHERE id=?');
  const routine = h.db.prepare('SELECT project_id,automation_id,kind,state,revision FROM assistant_routines WHERE assistant_id=?');
  await h.call('save', { ...expected[0], expectedInstructionsRevision: 0 });
  assert.deepEqual({ ...watch.get(id) }, { root_thread_id: id, watch_automation_id: null,
    watch_project_id: null, watch_revision: 7 });
  assert.deepEqual({ ...routine.get(id) }, { project_id: 'proj_example', automation_id: 'auto_example',
    kind: 'legacy', state: 'ready', revision: 7 });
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
    ('item',?,'watch','event','k','title','fact','{}',NULL,'normal','open',NULL,NULL,1,1,1,0,NULL)`).run(assistantId);
  db.prepare(`INSERT INTO assistant_work_launches (request_id,assistant_id,inbox_item_id,kind,project_id,request_hash,state,created_at,updated_at)
    VALUES ('req',?,'item','work-thread','proj_a','hash','reserved',1,1)`).run(assistantId);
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
    (?,?,'watch','event','same','title','fact','{}',NULL,'normal',?,?,?,1,1,1,0,NULL)`);
  item.run('a', assistantId, 'open', null, 'thr_work');
  assert.throws(() => item.run('b', assistantId, 'open', null, null), /UNIQUE/);
  assert.throws(() => item.run('b', otherId, 'open', null, 'thr_work'), /UNIQUE/);
  assert.throws(() => item.run('b', otherId, 'snoozed', null, null), /CHECK/);
  item.run('b', otherId, 'snoozed', 200, null);

  const launch = db.prepare(`INSERT INTO assistant_work_launches
    (request_id,assistant_id,inbox_item_id,kind,project_id,request_hash,state,thread_id,created_at,updated_at,observe_state)
    VALUES (?,?,?,'work-thread','proj_a','hash',?,?,1,1,?)`);
  launch.run('old', assistantId, 'a', 'failed', null, null);
  launch.run('current', assistantId, 'a', 'reserved', null, null);
  for (const state of ['reserved', 'submitting', 'linked'])
    assert.throws(() => launch.run('repeat', assistantId, 'a', state, null, state === 'linked' ? state : null), /UNIQUE/);
  db.exec("UPDATE assistant_work_launches SET state='linked',observe_state='linked',thread_id='thr_work' WHERE request_id='current'");
  assert.throws(() => launch.run('another', otherId, 'b', 'linked', 'thr_work', 'linked'), /UNIQUE/);
  const block = db.prepare("INSERT INTO assistant_memory_blocks VALUES (?,?,'k','t','b','user',1,0,1,1,0)");
  block.run('first', assistantId);
  assert.throws(() => block.run('repeat', assistantId), /UNIQUE/);
  block.run('second', otherId);
});

test('migration through v13 preserves the profile and all pinned SQL hashes', async t => {
  const { call, db, reload } = harness(t, { legacy: true });
  const expected = [{ ...profileInput, ...initialSop, ...initialProfile, threadId: null, avatar: null, archived: false, updatedAt: 123 }];
  assert.deepEqual(await call('list'), expected);
  assert.deepEqual({ ...db.prepare('SELECT * FROM assistant_profiles').get() }, {
    id: assistantId, name: profileInput.name, instructions: profileInput.instructions,
    preferences_json: JSON.stringify(profileInput.preferences), watch_project_id: null, watch_automation_id: null, watch_revision: 0,
    created_at: 123, avatar_json: null, updated_at: null,
    root_thread_id: null, root_start_nonce: null, instructions_revision: 0, instructions_updated_at: null,
    push_mode: 'off', push_quiet_start: null, push_quiet_end: null, push_timezone: null, push_daily_limit: 10, push_revision: 0,
    template_id: null, onboarding_state: 'none', profile_revision: 0,
    autonomy_level: 'L1', autonomy_daily_budget: 3, autonomy_loop_window_hours: 6, autonomy_quota_floor_pct: 15,
    autonomy_quota_action: 'wait', autonomy_respect_quiet: 1, autonomy_tripped_at: null, autonomy_tripped_reason: null,
    autonomy_revision: 0, summary: '', archived_at: null, allowed_tell_threads_json: '[]',
    autonomy_egress_scope: 'allowlist_and_children', autonomy_daily_egress_limit: 20,
  });
  const ledger = () => db.prepare('SELECT * FROM _bb_migrations ORDER BY id').all().map(row => ({ ...row }));
  const applied064 = ledger();
  const profile064 = db.prepare('SELECT * FROM assistant_profiles').all();
  // Reopening a 0.6.4 database must consult the ledger without issuing any SQL migrations.
  db.exec("UPDATE _bb_migrations SET applied_at=123");
  reload();
  assert.deepEqual(await call('list'), expected);
  assert.deepEqual(ledger(), applied064.map(row => ({ ...row, applied_at: 123 })));
  assert.deepEqual(db.prepare('SELECT * FROM assistant_profiles').all(), profile064);
  const hashes = db.prepare('SELECT statement_hash FROM _bb_migrations ORDER BY id').all().map(r => r.statement_hash);
  assert.equal(hashes.length, 15);
  assert.deepEqual(hashes, [
    '532bcc7f9b0a3bccb9e6c5cdd18db24e31041ceb1edfc3e925a3b0b93a656de6',
    '1ea8019e701716bca4907a3cc5ce4a30357fa1bb2e818d876771e9e00c54e968',
    '2c38e821433f0c3d7c36d66a3bd5db66d223a7a2f7c6907035fd3c5a182dc356',
    '7e27a0d9cedaa9fccae2b9e2e74f0dc020a4dcfd94126a39e1ff3ffd14632b48',
    'bf37f803715004fd4e909696e9fa9d2844831d5f109a1e19b819bf83ab2f029f',
    '988ab3088cc3c26d95625f7e872021d993eb6047b2b2190e5c592305e45d43a6',
    '0d37b7e32556c07eddd8390b6160b90115ce8c8d88daca6fbf5ba70f2f13ac67',
    'cc65e40ac57aba589a002a470bbd73905829ccfee0d70a9555c1ce1407f814f4',
    'ce54a38d86dd9a768d10b44435568896196e1fdad6c2879506e2163f8168874c',
    '48dffd4c088a99c9c5795e6d565fc8096eee4ba6c92a816f431a01c1871636e2',
    '7ddfd905994542008f555cb97dc73ba3ad395cccdec9470af267db66c1ef7796',
    '5e4ceafd8067d60625ea70effd1de42e6e83ea4fccac653b298642a5eac195e0',
    '99fa95e37c2bd962ed5fdbb86d77e53ca64244ea5c43250378c9f0781c4d83b1',
    '80f082f3b3234d38d0d6632936e361601313f55d6340d582e543f5f408a5c6a9',
    '10b74cb41f4a2523363c5347ad28dcbcd61d316d7706d78fcba6d7a5080f7d14',
  ]);
});

test('migration v5 → v6 preserves old data and enforces routine, interview and blueprint invariants', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
  migrate(db, storageMigrations.slice(0, 5));
  const profile = db.prepare(`INSERT INTO assistant_profiles
    (id,name,instructions,preferences_json,created_at,watch_project_id,watch_automation_id,watch_revision)
    VALUES (?,'Assistant','','{}',1,?,?,7)`);
  profile.run('asst_bound', 'proj_test', 'auto_old');
  profile.run('asst_repair', 'proj_test', null);
  profile.run('asst_missing_project', null, 'auto_partial');
  profile.run('asst_missing_project2', null, 'auto_partial');
  profile.run('asst_other', null, null);
  const originalProfiles = rows('assistant_profiles');
  const v5 = rows('_bb_migrations');
  migrate(db, storageMigrations.slice(0, 6));
  assert.deepEqual(rows('assistant_profiles'), originalProfiles);
  assert.deepEqual(rows('_bb_migrations').slice(0, 5), v5);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  const legacy = db.prepare('SELECT * FROM assistant_routines WHERE assistant_id=?').get('asst_bound');
  assert.match(legacy.id, /^routine_[a-f\d]{32}$/);
  assert.deepEqual([legacy.kind, legacy.project_id, legacy.automation_id, legacy.state, legacy.revision],
    ['legacy', 'proj_test', 'auto_old', 'ready', 7]);
  assert.equal(db.prepare('SELECT state FROM assistant_routines WHERE assistant_id=?').get('asst_repair').state, 'failed');
  const missingProjects = db.prepare("SELECT state,automation_id FROM assistant_routines WHERE assistant_id LIKE 'asst_missing_project%'").all();
  assert.deepEqual(missingProjects.map(r => [r.state, r.automation_id]), [['failed', null], ['failed', null]]);
  const migratedRoutines = rows('assistant_routines');
  const v6 = rows('_bb_migrations');
  migrate(db, storageMigrations.slice(0, 6));
  assert.deepEqual(rows('assistant_routines'), migratedRoutines);
  assert.deepEqual(rows('_bb_migrations'), v6);

  const add = db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,created_at,updated_at)
    VALUES (?,?,'watcher','proj_test',?,'ready',1,1)`);
  add.run('routine_new', 'asst_bound', 'auto_new');
  add.run('routine_local', 'asst_bound', null);
  add.run('routine_local2', 'asst_bound', null);
  assert.throws(() => add.run('routine_duplicate', 'asst_other', 'auto_old'), /UNIQUE/);
  assert.throws(() => db.exec("DELETE FROM assistant_profiles WHERE id='asst_bound'"), /FOREIGN KEY/);
  const addOp = db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,
    result_json,created_at,updated_at) VALUES (?,'routine_new','update','hash','{}',?,?,1,1)`);
  addOp.run('first', 'pending', null);
  assert.throws(() => addOp.run('second', 'uncertain', null), /UNIQUE/);
  addOp.run('tick', 'done', '{}');
  db.exec("UPDATE assistant_routine_ops SET state='done',result_json='{}' WHERE request_id='first'");
  addOp.run('second', 'pending', null);
  const interview = db.prepare(`INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,
    thread_id,state,created_at,updated_at) VALUES (?,?,'hash','proj_test',?,?,?,1,1)`);
  assert.throws(() => interview.run('a', 'r1', 'n1', null, 'open'), /CHECK/);
  interview.run('a', 'r1', 'n1', 'thr_a', 'open');
  assert.throws(() => interview.run('b', 'r2', 'n1', null, 'starting'), /UNIQUE/);
  assert.throws(() => interview.run('b', 'r2', 'n2', 'thr_a', 'open'), /UNIQUE/);
  interview.run('b', 'r2', 'n2', null, 'starting');
  db.exec("INSERT INTO assistant_blueprints(interview_id,blueprint_json) VALUES ('a','{}'),('b','{}')");
  assert.throws(() => db.exec("UPDATE assistant_blueprints SET apply_hash='hash' WHERE interview_id='a'"), /CHECK/);
  const apply = db.prepare(`UPDATE assistant_blueprints SET apply_request_id='app',apply_hash='hash',
    apply_result_json='{}',applied_at=1 WHERE interview_id=?`);
  apply.run('a');
  assert.throws(() => apply.run('b'), /UNIQUE/);
  db.exec("DELETE FROM assistant_interviews WHERE interview_id='a'");
  assert.equal(rows('assistant_blueprints').length, 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('migration v13 dedupes bound watch targets into ready legacy routines and clears the columns', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db, storageMigrations.slice(0, 13));
  db.exec(`INSERT INTO assistant_profiles (id,name,instructions,preferences_json,created_at,updated_at,watch_project_id,watch_automation_id,watch_revision)
    VALUES ('asst_bound','Bound','SOP','{}',10,20,'proj_a','auto_a',5),
      ('asst_dup','Duplicate','','{}',11,21,'proj_b','auto_b',0),
      ('asst_free','Free','','{}',12,null,null,null,0);
    INSERT INTO assistant_routines (id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
    VALUES ('routine_existing','asst_dup','watcher','proj_b','auto_b','ready',2,7,8);`);
  migrate(db, storageMigrations);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const legacy = db.prepare("SELECT * FROM assistant_routines WHERE assistant_id='asst_bound'").get();
  assert.match(legacy.id, /^routine_[a-f\d]{32}$/);
  assert.deepEqual([legacy.kind, legacy.project_id, legacy.automation_id, legacy.state, legacy.revision,
    legacy.created_at, legacy.updated_at], ['legacy', 'proj_a', 'auto_a', 'ready', 0, 20, 20]);
  assert.deepEqual(db.prepare("SELECT id FROM assistant_routines WHERE assistant_id='asst_dup'").all().map(row => row.id),
    ['routine_existing']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assistant_routines WHERE assistant_id='asst_free'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assistant_routines').get().n, 2);
  assert.deepEqual(db.prepare('SELECT id,watch_project_id,watch_automation_id,watch_revision FROM assistant_profiles ORDER BY id')
    .all().map(row => ({ ...row })), [
    { id: 'asst_bound', watch_project_id: null, watch_automation_id: null, watch_revision: 5 },
    { id: 'asst_dup', watch_project_id: null, watch_automation_id: null, watch_revision: 0 },
    { id: 'asst_free', watch_project_id: null, watch_automation_id: null, watch_revision: 0 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM _bb_migrations').get().n, storageMigrations.length);
  const migratedRoutines = db.prepare('SELECT * FROM assistant_routines ORDER BY 1').all();
  migrate(db, storageMigrations);
  assert.deepEqual(db.prepare('SELECT * FROM assistant_routines ORDER BY 1').all(), migratedRoutines);
});

test('populated v6 → v7 rolls back on error, preserves old rows, and reopens cleanly with FK enabled', t => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'assistants-v7-'));
  const path = join(directory.path, 'fixture.db');
  let db = new DatabaseSync(path);
  t.after(() => {
    try { db.close(); } finally { directory.remove(); }
  });
  const rows = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all().map(row => ({ ...row }));
  const v6 = storageMigrations.slice(0, 6);
  const v7 = storageMigrations.slice(0, 7);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  migrate(db, v6);
  db.exec(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,watch_revision)
    VALUES ('a','Profile','SOP','{}',1,3),('b','Other','','{}',2,0);
    INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,thread_id,state,created_at,updated_at)
      VALUES ('i','request','hash','project','nonce','thread','open',10,11);
    INSERT INTO assistant_blueprints(interview_id,blueprint_json) VALUES ('i','{}');
    INSERT INTO assistant_routines(id,assistant_id,kind,project_id,state,created_at,updated_at)
      VALUES ('r','a','ritual','project','draft',2,3);`);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  const before = new Map(tables.map(table => [table, rows(table)]));
  const structure = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
  assert.throws(() => migrate(db, [...v6, storageMigrations[6] + 'INSERT INTO absent_table VALUES (1);']), /no such table/);
  assert.deepEqual(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all(), structure);
  for (const [table, entries] of before) assert.deepEqual(rows(table), entries);

  migrate(db, v7);
  const journal = rows('_bb_migrations');
  assert.equal(journal.length, 7);
  db.close();
  db = new DatabaseSync(path);
  migrate(db, v7);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(rows('_bb_migrations'), journal);
  for (const [table, entries] of before) {
    const actual = rows(table).slice(0, entries.length);
    assert.deepEqual(actual.map((row, index) =>
      Object.fromEntries(Object.keys(entries[index]).map(key => [key, row[key]]))), entries, table);
  }
  assert.deepEqual({ ...db.prepare('SELECT template_id,onboarding_state,profile_revision FROM assistant_profiles WHERE id=?').get('a') },
    { template_id: null, onboarding_state: 'none', profile_revision: 0 });
});

test('fresh v7 and populated v7 → v8 databases pass integrity checks and reopen idempotently', t => {
  const v8 = storageMigrations.slice(0, 8);
  const directory = mkdtempDisposableSync(join(tmpdir(), 'assistants-v8-'));
  const path = join(directory.path, 'fixture.db');
  let db = new DatabaseSync(path);
  t.after(() => { try { db.close(); } finally { directory.remove(); } });
  const rows = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all();
  function verify() {
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  }
  migrate(db, storageMigrations.slice(0, 7));
  verify();
  assert.equal(rows('_bb_migrations').length, 7);
  db.exec(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,profile_revision)
    VALUES ('p','Profile','SOP','{}',4,12);
    INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,created_at,updated_at)
    VALUES ('launch','p','work-thread','proj_a','hash','failed',3,4);`);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const before = new Map(tables.map(({ name }) => [name, rows(name)]));
  const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='profile_edit_revision'").get();
  migrate(db, v8);
  const journal = rows('_bb_migrations');
  assert.equal(journal.length, 8);
  for (const [table, entries] of before) {
    if (!entries.length) assert.equal(rows(table).length, 0, table);
    else if (table !== '_bb_migrations') {
      const cols = Object.keys(entries[0]).join(',');
      assert.deepEqual(db.prepare(`SELECT ${cols} FROM ${table} ORDER BY 1`).all(), entries, table);
    }
  }
  assert.equal(rows('assistant_work_launches')[0].autonomy_level, null);
  assert.equal(rows('assistant_profiles')[0].autonomy_level, 'L1');
  assert.deepEqual(db.prepare("SELECT sql FROM sqlite_schema WHERE name='profile_edit_revision'").get(), trigger);
  db.exec(`UPDATE assistant_profiles SET autonomy_level='L2',autonomy_daily_budget=5,autonomy_revision=1,
    autonomy_tripped_at=100,autonomy_tripped_reason='Guard' WHERE id='p'`);
  assert.equal(rows('assistant_profiles')[0].profile_revision, 12);
  verify();
  db.close();
  db = new DatabaseSync(path);
  migrate(db, v8);
  verify();
  assert.deepEqual(rows('_bb_migrations'), journal);
  assert.equal(rows('assistant_profiles')[0].autonomy_revision, 1);
  assert.equal(rows('assistant_global_state')[0].decision_retention_days, 30);
});

test('v8 checks autonomy ranges, trip pairs, singleton, tickets and UTF-8 JSON limits', t => {
  const { db } = harness(t, { legacy: true });
  for (const assignment of ["autonomy_level='L4'", 'autonomy_daily_budget=0', 'autonomy_daily_budget=20.1',
    'autonomy_loop_window_hours=73', 'autonomy_quota_floor_pct=96', "autonomy_quota_action='retry'",
    'autonomy_respect_quiet=2', 'autonomy_revision=-1', "autonomy_tripped_at=-1,autonomy_tripped_reason='reason'",
    "autonomy_tripped_at=1,autonomy_tripped_reason=''", 'autonomy_tripped_at=1', "autonomy_tripped_reason='reason'"])
    assert.throws(() => db.exec(`UPDATE assistant_profiles SET ${assignment}`), /CHECK|set together/, assignment);
  assert.throws(() => db.exec(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,autonomy_tripped_at)
    VALUES ('p','N','','{}',0,1)`), /set together/);
  assert.throws(() => db.exec('INSERT INTO assistant_global_state(id) VALUES (2)'), /CHECK/);
  for (const assignment of ['max_parallel=11','decision_retention_days=6','epoch=-1','paused=2','revision=-1'])
    assert.throws(() => db.exec(`UPDATE assistant_global_state SET ${assignment}`), /CHECK/, assignment);

  const launch = db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,
    created_at,updated_at,autonomy_level,claim_ticket,guard_state) VALUES (?,?,'work-thread','proj_test','hash','failed',0,0,?,?,?)`);
  launch.run('r1', assistantId, 'L2', 'ticket', 'pending');
  assert.throws(() => launch.run('r2', assistantId, 'L3', 'ticket', 'clean'), /UNIQUE/);
  assert.throws(() => launch.run('r2', assistantId, 'L1', null, 'clean'), /CHECK/);
  assert.throws(() => launch.run('r2', assistantId, null, null, 'invalid'), /CHECK/);

  const decision = db.prepare(`INSERT INTO assistant_decisions(id,epoch,action,policy,outcome,reason,metadata_json,created_at,updated_at)
    VALUES (?,0,?,'test',?,'',?,0,0)`);
  decision.run('d', 'approval', 'pending', JSON.stringify('Ж'.repeat(4095)));
  assert.throws(() => decision.run('d2', 'launch', 'allowed', JSON.stringify('Ж'.repeat(4096))), /CHECK/);
  assert.throws(() => decision.run('d2', 'launch', 'allowed', '{'), /CHECK/);
  assert.throws(() => decision.run('d2', 'spawn', 'allowed', '{}'), /CHECK/);
  assert.throws(() => decision.run('d2', 'launch', 'none', '{}'), /CHECK/);

  const approval = db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
    payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,'thr_a','command','Title',?,?,?,'pending',1,0)`);
  approval.run('a', 'd', assistantId, JSON.stringify('Ж'.repeat(32767)), 'hash', 'a');
  assert.throws(() => approval.run('b', 'd', assistantId, '{}', 'other', 'b'), /UNIQUE/);
  db.exec("UPDATE assistant_approvals SET status='denied'");
  assert.throws(() => approval.run('b', 'd', assistantId, '{}', 'hash', 'b'), /UNIQUE/);
  assert.throws(() => approval.run('b', 'd', assistantId, JSON.stringify('Ж'.repeat(32768)), 'hash2', 'b'), /CHECK/);
  assert.throws(() => approval.run('b', 'absent', assistantId, '{}', 'hash2', 'b'), /FOREIGN KEY/);
});

test('v7 enforces origin, UTF-8 object limits, revisions, and cascading targets independently of templates', async t => {
  const { db, call } = harness(t, { legacy: true });
  const template = db.prepare('INSERT INTO assistant_templates VALUES (?,?,?,1,1)');
  for (const [id, json, revision] of [['builtin:x', '{}', 1], ['user:', '{}', 1], ['user:x', '[]', 1],
    ['user:x', '{', 1], ['user:x', '{}', 0], ['user:x', '{}', 1.5], ['user:x', '{}', 'bad']])
    assert.throws(() => template.run(id, json, revision), /CHECK/);
  const largest = JSON.stringify({ text: 'я'.repeat(131066) + 'a' });
  assert.equal(Buffer.byteLength(largest), 262144);
  template.run('user:source', largest, 1);
  assert.throws(() => template.run('user:x', largest.replace('a"', 'aa"'), 1), /CHECK/);

  const update = db.prepare('UPDATE assistant_profiles SET template_id=?,onboarding_state=?,profile_revision=? WHERE id=?');
  for (const [source, onboarding, revision] of [[null, 'offered', 0], [null, 'closed', 0], ['user:source', 'off', 0],
    ['user:source', 'offered', -1]])
    assert.throws(() => update.run(source, onboarding, revision, assistantId), /CHECK/);
  update.run('user:source', 'offered', 0, assistantId);
  assert.throws(() => db.exec('UPDATE assistant_profiles SET template_id=NULL'), /CHECK/);
  db.exec("DELETE FROM assistant_templates WHERE id='user:source'");

  const seed = db.prepare("INSERT INTO assistant_routine_seeds VALUES ('seed',?,?,?,1,1)");
  assert.throws(() => seed.run(assistantId, 'null', 1), /CHECK/);
  assert.throws(() => seed.run(assistantId, '{}', 0), /CHECK/);
  assert.throws(() => seed.run('missing', '{}', 1), /FOREIGN KEY/);
  seed.run(assistantId, '{}', 1);
  const interview = db.prepare(`INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,
    state,created_at,updated_at,target_assistant_id,base_digest,source_template_id,source_template_revision)
    VALUES (?,?, 'hash','proj_test',?,'starting',1,1,?,?,?,?)`);
  assert.throws(() => interview.run('a', 'a', 'a', 'missing', 'd', null, null), /FOREIGN KEY/);
  assert.throws(() => interview.run('a', 'a', 'a', assistantId, null, null, null), /CHECK/);
  assert.throws(() => interview.run('a', 'a', 'a', null, null, 'user:source', null), /CHECK/);
  interview.run('a', 'a', 'a', assistantId, 'digest', null, null);
  interview.run('b', 'b', 'b', null, null, 'user:source', 1);
  const receipt = db.prepare("INSERT INTO assistant_template_receipts VALUES ('req','hash',?,1)");
  assert.throws(() => receipt.run('null'), /CHECK/);
  receipt.run('{}');
  assert.throws(() => receipt.run('{}'), /UNIQUE/);
  await call('discardDraft', { id: assistantId });
  assert.deepEqual(db.prepare('SELECT * FROM assistant_routine_seeds').all(), []);
  assert.equal(db.prepare('SELECT interview_id FROM assistant_interviews').get().interview_id, 'b');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('profile CAS, legacy edits and root binding advance only the intended revisions and onboarding state', async t => {
  const { db, call } = harness(t, { legacy: true });
  const [initial] = await call('list');
  assert.equal(initial.profileRevision, 0);
  await call('save', { ...profileInput, expectedProfileRevision: 0 });
  assert.equal((await call('list'))[0].profileRevision, 0);
  await call('save', { ...profileInput, avatar, expectedProfileRevision: 0 });
  const [edited] = await call('list');
  assert.equal(edited.profileRevision, 1);
  await assert.rejects(call('save', { ...profileInput, name: 'Stale', expectedProfileRevision: 0 }), { code: 'CONFLICT' });
  assert.deepEqual((await call('list'))[0], edited);
  await call('save', { ...profileInput, avatar: null, name: 'New name', instructions: 'New SOP',
    preferences: { ...profileInput.preferences, hostId: 'host_other' } });
  assert.equal((await call('list'))[0].profileRevision, 2);
  assert.ok((await call('sopSave', { assistantId, text: 'Edited directly', expectedRevision: 1 })).ok);
  assert.equal((await call('list'))[0].profileRevision, 3);
  db.exec("UPDATE assistant_profiles SET template_id='user:removed',onboarding_state='offered'");
  const [offered] = await call('list');
  assert.equal(offered.onboardingState, 'offered');
  assert.equal(offered.templateId, 'user:removed');
  assert.equal(offered.profileRevision, 3);
  const started = await call('start', { id: assistantId, request: composerRequest });
  assert.deepEqual(await call('start', { id: assistantId, request: composerRequest }), started);
  const [closed] = await call('list');
  assert.deepEqual([closed.threadId, closed.onboardingState, closed.profileRevision], [started.threadId, 'closed', 3]);
});

test('v4 → v5 preserves every launch and inbox row with foreign keys enabled (H2)', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  migrate(db, storageMigrations.slice(0, 4));
  db.exec("INSERT INTO assistant_profiles (id,name,instructions,preferences_json,created_at) VALUES ('owner','Owner','','{}',1)");
  const inbox = db.prepare(`INSERT INTO assistant_inbox_items VALUES
    (?,'owner',?,?,?,'title','evidence','{"kind":"chat"}','recommendation','urgent','snoozed',500,?,1,2,3,4)`);
  const launch = db.prepare("INSERT INTO assistant_work_launches VALUES (?,'owner',?,?,'project','hash',?,?,1,2)");
  for (const state of ['reserved','submitting','linked','failed']) {
    for (const kind of ['work-thread','launched-thread']) {
      for (const withItem of [true, false]) {
        const id = [state, kind, withItem].join('/');
        const thread = state === 'linked' ? 'thread/' + id : null;
        if (withItem) inbox.run(id, kind === 'work-thread' ? 'watch' : 'assistant',
          kind === 'work-thread' ? 'event' : 'launch_proposal', id, thread);
        launch.run(id, withItem ? id : null, kind, state, thread);
      }
    }
  }
  const rows = table => db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all();
  const oldLaunches = rows('assistant_work_launches'), oldItems = rows('assistant_inbox_items');
  assert.equal(oldLaunches.length, 16);
  assert.equal(oldItems.length, 8);
  const oldSchema = rows('sqlite_schema'), oldLedger = rows('_bb_migrations');
  assert.throws(() => migrate(db, [...storageMigrations, 'SELECT * FROM missing_table']), /missing_table/);
  assert.deepEqual(rows('sqlite_schema'), oldSchema);
  assert.deepEqual(rows('_bb_migrations'), oldLedger);
  assert.deepEqual(rows('assistant_work_launches'), oldLaunches);
  assert.deepEqual(rows('assistant_inbox_items'), oldItems);

  migrate(db, storageMigrations);
  const newLedger = rows('_bb_migrations');
  for (let pass = 0; pass < 2; pass++) {
    // Select every pre-existing column to detect lost links or changes to user data as well as lost rows.
    for (const [table, before] of [['assistant_work_launches', oldLaunches], ['assistant_inbox_items', oldItems]]) {
      assert.deepEqual(db.prepare('SELECT ' + Object.keys(before[0]).join(',') + ' FROM ' + table + ' ORDER BY 1').all(), before);
    }
    for (const row of rows('assistant_work_launches')) {
      assert.equal(row.observe_state, row.state === 'linked' ? 'linked' : null);
      assert.equal(row.observe_revision, 0);
      assert.equal(row.report_count, 0);
    }
    assert.ok(rows('assistant_inbox_items').every(row => row.work_outcome === null));
    assert.deepEqual(rows('_bb_migrations'), newLedger);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_m5_*'").all(), []);
    if (!pass) migrate(db, storageMigrations);
  }
});

test('an orphan discovered while copying v4 launches rolls back both table rebuilds', t => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  migrate(db, storageMigrations.slice(0, 4));
  db.exec("INSERT INTO assistant_profiles (id,name,instructions,preferences_json,created_at) VALUES ('owner','Owner','','{}',1)");
  db.exec("INSERT INTO assistant_work_launches VALUES ('request','owner','missing','work-thread','p','h','submitting',NULL,1,2)");
  db.exec('PRAGMA foreign_keys=ON');
  const before = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
  assert.throws(() => migrate(db, storageMigrations), /FOREIGN KEY/);
  assert.deepEqual(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all(), before);
  assert.equal(db.prepare('SELECT inbox_item_id FROM assistant_work_launches').get().inbox_item_id, 'missing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM _bb_migrations').get().n, 4);
});

test('migration ledger adopts legacy hashes atomically and rejects a changed statement', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  db.exec('INSERT INTO _bb_migrations VALUES (0,123),(8,456)');
  db.exec(storageMigrations[0]);
  const ledger = () => db.prepare('SELECT * FROM _bb_migrations ORDER BY id').all();
  assert.throws(() => migrate(db, [storageMigrations[0], 'invalid SQL']), /syntax error/);
  assert.ok(ledger().every(row => row.statement_hash === null));
  migrate(db, storageMigrations.slice(0, 1));
  const before = ledger();
  assert.equal(before[0].applied_at, 123);
  assert.equal(before[0].statement_hash, '532bcc7f9b0a3bccb9e6c5cdd18db24e31041ceb1edfc3e925a3b0b93a656de6');
  assert.equal(before[1].statement_hash, 'legacy-unknown');
  assert.throws(() => migrate(db, [storageMigrations[0] + ' ']), /migration 0 does not match/);
  assert.deepEqual(ledger(), before);
});

test('v5 checks, unique indexes and cascades protect work reports, accepts and push deliveries', t => {
  const { db } = harness(t, { legacy: true });
  const item = db.prepare(`INSERT INTO assistant_inbox_items
    (id,assistant_id,source,kind,dedupe_key,title,evidence,source_ref_json,importance,status,work_thread_id,work_outcome,
      created_at,updated_at,last_seen_at,revision) VALUES (?,?,?, ?,?,'title','evidence','{}','normal','open',?,?,1,1,1,0)`);
  const put = (id, source, kind, thread, outcome) => item.run(id, assistantId, source, kind, id, thread, outcome);
  put('event', 'watch', 'event', 'thread', null);
  put('result', 'work', 'work_result', 'thread', 'blocked');
  assert.throws(() => put('duplicate', 'work', 'work_result', 'thread', 'done'), /UNIQUE/);
  for (const fields of [['watch','work_result','t','done'], ['work','event','t',null], ['work','work_result',null,'done'],
    ['work','work_result','t',null], ['watch','event','t','done'], ['work','work_result','t','unknown']])
    assert.throws(() => put('bad', ...fields), /CHECK/);
  const launch = db.prepare(`INSERT INTO assistant_work_launches
    (request_id,assistant_id,kind,project_id,request_hash,state,thread_id,observe_state,result_item_id,created_at,updated_at)
    VALUES (?,?,'work-thread','p','h','linked',?,'linked','result',1,1)`);
  launch.run('request', assistantId, 'thread');
  assert.throws(() => launch.run('other', assistantId, 'different'), /UNIQUE/);
  const rejects = (table, assignments) => {
    for (const assignment of assignments)
      assert.throws(() => db.exec('UPDATE ' + table + ' SET ' + assignment), /CHECK/, assignment);
  };
  rejects('assistant_work_launches', ['observe_state=NULL', "state='reserved'", "observe_state='other'",
    "observe_state='reported', idle_due_at=2", 'observe_revision=-1', 'report_count=-1', "last_signal='other'"]);
  rejects('assistant_profiles', ["push_mode='other'", 'push_quiet_start=-1', 'push_quiet_end=1440',
    'push_daily_limit=0', 'push_daily_limit=51', 'push_revision=-1']);
  const report = db.prepare("INSERT INTO assistant_work_reports VALUES (?,'request',1,'done','s','[]','[]','[]','hash',1)");
  report.run('report');
  assert.throws(() => report.run('other'), /UNIQUE/);
  rejects('assistant_work_reports', ['seq=0', "status='settled'"]);
  const accept = db.prepare("INSERT INTO assistant_memory_accepts VALUES ('report',0,?,'block',1)");
  accept.run(assistantId);
  assert.throws(() => accept.run(assistantId), /UNIQUE/);
  rejects('assistant_memory_accepts', ['candidate_index=-1', 'candidate_index=5']);
  const delivery = db.prepare("INSERT INTO assistant_push_deliveries VALUES ('result',0,?,'urgent','sent',NULL,'[]','day',1,1)");
  delivery.run(assistantId);
  assert.throws(() => delivery.run(assistantId), /UNIQUE/);
  rejects('assistant_push_deliveries', ['item_revision=-1', "reason='done'", "state='lost'"]);
  db.exec("DELETE FROM assistant_inbox_items WHERE id='result'");
  assert.equal(db.prepare('SELECT result_item_id FROM assistant_work_launches').get().result_item_id, null);
  db.prepare('DELETE FROM assistant_profiles WHERE id=?').run(assistantId);
  for (const table of ['inbox_items','work_launches','work_reports','memory_accepts','push_deliveries'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM assistant_' + table).get().n, 0);
});

test('work and push RPCs return NOT_FOUND for missing cards and profiles', async t => {
  const { call } = harness(t);
  for (const [name, input] of [
    ['workResultGet', { itemId: 'item' }],
    ['workMemoryAccept', { itemId: 'item', reportId: 'report', candidateIndex: 0, expectedItemRevision: 0 }],
    ['pushTest', { assistantId }], ['pushSettingsGet', { assistantId }],
    ['pushSettingsSave', { assistantId, expectedRevision: 0, mode: 'off', quietHours: null, timezone: 'UTC', dailyLimit: 10 }],
  ]) {
    const result = await call(name, input);
    assert.equal(result.ok, false, name);
    assert.equal(result.code, 'NOT_FOUND', name);
  }
});

test('list treats malformed or unsupported avatar JSON as null', async t => {
  const { call, db } = harness(t, { legacy: true });
  const write = db.prepare('UPDATE assistant_profiles SET avatar_json = ? WHERE id = ?');
  let profileRevision = 0;
  for (const json of ['{', '{"v":2,"kind":"initials","color":"blue"}', '{"v":1,"kind":"unknown"}', 'false']) {
    write.run(json, assistantId);
    const [profile] = await call('list');
    assert.deepEqual(profile, { ...profileInput, ...initialSop, ...initialProfile, profileRevision: ++profileRevision,
      threadId: null, avatar: null, archived: false, updatedAt: 123 });
  }
});

test('save creates a draft, then updates its fields and timestamp', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { call, db, invalidate } = harness(t);
  assert.deepEqual(await call('save', { ...profileInput, allowedTellThreads: ['thr_orchestrator'] }), { id: assistantId });
  assert.equal(db.prepare('SELECT allowed_tell_threads_json FROM assistant_profiles WHERE id=?').get(assistantId).allowed_tell_threads_json, '[]');
  assert.deepEqual(await call('list'), [{ ...profileInput, ...initialProfile, instructionsRevision: 0, instructionsUpdatedAt: 1000, threadId: null, avatar: null, archived: false, updatedAt: 1000 }]);

  t.mock.timers.setTime(2000);
  const edited = { ...profileInput, name: 'Release Watch', instructions: 'Only stable releases.', avatar };
  await call('save', edited);
  assert.deepEqual(await call('list'), [{ ...edited, ...initialProfile, profileRevision: 1, instructionsRevision: 1, instructionsUpdatedAt: 2000, threadId: null, archived: false, updatedAt: 2000 }]);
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
  const { call } = harness(t, { rows: [thread], locale: 'ru', metadata: new Map([[thread.id, { assistantId: otherId }]]) });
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
  const { call, threads } = harness(t, { locale: 'ru' });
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
  const { call, threads } = harness(t, { locale: 'ru' });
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
  assert.deepEqual(profiles.get(assistantId), { ...profileInput, ...initialProfile, instructionsRevision: 0, instructionsUpdatedAt: 1000, threadId: active.id,
    rootProjectId: active.projectId, archived: false, avatar: null, updatedAt: 1600 });
  assert.deepEqual(profiles.get(otherId), { ...profileInput, ...initialProfile, instructionsRevision: 0, instructionsUpdatedAt: 1000, id: otherId,
    threadId: archived.id, rootProjectId: archived.projectId, archived: true, avatar: null, updatedAt: 1000 });
  assert.deepEqual(profiles.get(imported.id), {
    id: imported.id, name: 'Legacy Watch', instructions: '', preferences: profileInput.preferences,
    ...initialSop, ...initialProfile, threadId: imported.id, rootProjectId: imported.projectId, archived: true, avatar: null, updatedAt: 200,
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
  assert.equal(invalidate.mock.callCount(), 6);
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
    rows: [thread, imported], importedId: imported.id, metadata: new Map([[thread.id, { assistantId }]]), locale: 'ru',
  });
  await call('save', { ...profileInput, name: 'Release "Watch"' });
  await call('list');
  const config = { thread, pluginMetadata: { assistantId } };
  const tools = [...rootToolNames, autonomyToolNames.status];
  assert.deepEqual(configure(config), {
    tools, skills: [], instructions: 'Твоё имя — "Release \\"Watch\\"".\n\n' + profileInput.instructions,
  });
  assert.deepEqual(configure({ thread: imported, pluginMetadata: {} }), {
    tools, skills: [], instructions: 'Твоё имя — "Legacy Watch".',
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
  const read = h.db.prepare('SELECT created_at FROM assistant_profiles WHERE id=?');
  assert.equal(read.get(ids[0]).created_at, 1);
  await h.call('save', { ...profileInput, id: ids[0], avatar });
  await h.call('save', { ...profileInput, id: ids[0] });
  assert.deepEqual((await h.call('list'))[0].avatar, avatar);
  assert.equal(read.get(ids[0]).created_at, 1);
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
        `INSERT INTO assistant_routines (id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
         VALUES ('routine_legacy',?,'legacy','proj_x','auto_x','ready',7,1,1)`,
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
    assert.deepEqual(await h.call('routineList', { assistantId: otherId }), { ok: true, data: [] });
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

test('deleteProfile removes a draft profile and rejects active unarchived roots', async t => {
  const { call, db } = harness(t, { legacy: true });
  const draft = await call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  assert.equal(draft.data.deleted, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 0);
  assert.equal((await call('deleteProfile', { id: assistantId, confirm: true })).code, 'NOT_FOUND');
});

test('deleteProfile rejects a live root and accepts it once archived or deleted', async t => {
  const rows = [];
  const h = harness(t, { rows, legacy: true });
  const root = makeThread('thr_live_root');
  rows.push(root);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  const active = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(active.ok, false);
  assert.equal(active.code, 'CONFLICT');
  root.archivedAt = 10;
  const archived = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 0);
});

test('routineBadges distinguishes missing automation, unavailable Automations and local pause', async t => {
  const records = [
    automationRecord('auto_ok'),
    automationRecord('auto_paused', 'proj_test', { enabled: false }),
    automationRecord('auto_local'),
    automationRecord('auto_failed', 'proj_test', { lastRunStatus: 'failed' }),
    automationRecord('auto_uncertain'),
  ];
  const h = harness(t, { legacy: true, rpcReplies: {
    'automations/automations_list': async ({ input }) => {
      if (input.projectId === 'proj_down') throw Object.assign(new Error('down'), { status: 503 });
      return records.filter(record => record.projectId === input.projectId);
    },
  } });
  const insert = h.db.prepare(`INSERT INTO assistant_routines
    (id,assistant_id,kind,project_id,automation_id,state,revision,desired_config_json,created_at,updated_at)
    VALUES (?,?,'watcher',?,?,?,0,?,1,1)`);
  const desired = enabled => JSON.stringify({ enabled });
  for (const [routineId, project, automation, state, enabled] of [
    ['routine_00000000000000000000000000000001', 'proj_test', 'auto_ok', 'ready', true],
    ['routine_00000000000000000000000000000002', 'proj_test', 'auto_paused', 'ready', true],
    ['routine_00000000000000000000000000000003', 'proj_test', 'auto_local', 'ready', false],
    ['routine_00000000000000000000000000000004', 'proj_test', 'auto_missing', 'ready', true],
    ['routine_00000000000000000000000000000005', 'proj_test', 'auto_failed', 'ready', true],
    ['routine_00000000000000000000000000000006', 'proj_test', 'auto_uncertain', 'uncertain', true],
    ['routine_00000000000000000000000000000007', 'proj_down', 'auto_down', 'ready', false],
    ['routine_00000000000000000000000000000008', 'proj_test', null, 'waiting_root', true],
  ]) insert.run(routineId, assistantId, project, automation, state, desired(enabled));
  const result = await h.call('routineBadges', { ids: [assistantId] });
  const item = (routineId, patch = {}) => ({ assistantId, routineId, enabled: true, paused: false,
    missing: false, unavailable: false, conflict: false, attention: false, ...patch });
  assert.deepEqual(result, { ok: true, data: { items: [
    item('routine_00000000000000000000000000000001'),
    item('routine_00000000000000000000000000000002', { enabled: false, paused: true, conflict: true, attention: true }),
    item('routine_00000000000000000000000000000003', { paused: true }),
    item('routine_00000000000000000000000000000004', { enabled: false, missing: true, attention: true }),
    item('routine_00000000000000000000000000000005', { attention: true }),
    item('routine_00000000000000000000000000000006', { conflict: true, attention: true }),
    item('routine_00000000000000000000000000000007', { enabled: false, paused: true, unavailable: true, attention: true }),
    item('routine_00000000000000000000000000000008', { enabled: false, attention: true }),
  ] } });
});

test('routineCandidates merges root and project matches, filters foreign recipients and marks partial reads', async t => {
  const rows = [];
  const root = makeThread('thr_candidates');
  rows.push(root);
  let failTarget = false;
  const targetAgent = automationRecord('auto_agent', 'proj_test', { name: 'Target agent', execution: agentExecution(root.id) });
  const watchScript = automationRecord('auto_watch', 'proj_test', { name: 'Watch script',
    execution: scriptExecution({ BB_WATCH_THREAD_ID: root.id }) });
  const manual = automationRecord('auto_manual', 'proj_test', { name: 'Manual' });
  const foreign = automationRecord('auto_foreign', 'proj_test', { name: 'Foreign', execution: agentExecution('thr_other') });
  const h = harness(t, { rows, legacy: true,
    sdk: { projects: { list: async () => [{ id: 'proj_test' }, { id: 'proj_other' }] } },
    rpcReplies: {
      'automations/automations_list': async ({ input }) => {
        if (input.targetThreadId === root.id) {
          if (failTarget) throw Object.assign(new Error('down'), { status: 503 });
          return [targetAgent, watchScript];
        }
        if (input.projectId === 'proj_test') return [targetAgent, watchScript, manual, foreign];
        if (input.projectId === 'proj_other') return [];
        throw Object.assign(new Error('missing'), { status: 404 });
      },
    },
  });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  const item = (record, match) => ({
    target: { projectId: record.projectId, automationId: record.id }, mode: record.execution.mode,
    name: record.name, enabled: record.enabled, match, updatedAt: record.updatedAt,
  });
  assert.deepEqual(await h.call('routineCandidates', { id: assistantId }), { ok: true, data: {
    items: [item(targetAgent, 'target-thread'), item(watchScript, 'watch-env')], partial: false,
  } });
  assert.deepEqual(await h.call('routineCandidates', { id: assistantId, projectId: 'proj_test' }), { ok: true, data: {
    items: [item(targetAgent, 'target-thread'), item(watchScript, 'watch-env'), item(manual, 'manual')], partial: false,
  } });
  failTarget = true;
  assert.deepEqual(await h.call('routineCandidates', { id: assistantId }), { ok: true, data: {
    items: [item(watchScript, 'watch-env')], partial: true,
  } });
  assert.equal((await h.call('routineCandidates', { id: assistantId, projectId: 'proj_unknown' })).code, 'NOT_FOUND');
});

test('deleteProfile reports LAUNCH_UNCERTAIN for an in-flight launch and skips external automation deletes', async t => {
  const calls = [];
  const h = harness(t, { legacy: true, rpcReplies: {
    'automations/automations_delete': async ({ input }) => { calls.push(input); return { ok: true }; },
    'automations/automations_pause': async ({ input }) => { calls.push(input); return { ok: true }; },
  } });
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
    VALUES ('routine_doomed','${assistantId}','ritual','proj_test','auto_doomed','ready',0,1,1)`).run();
  h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,created_at,updated_at)
    VALUES ('wl_submit','${assistantId}','work-thread','proj_test','hash','submitting',1,1)`).run();
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.code, 'LAUNCH_UNCERTAIN');
  assert.deepEqual(calls, []);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
});

test('thread.delete_finalize detaches the root binding, preserves routine bindings, and proceeds', async t => {
  const rows = [];
  const externalCalls = [];
  const automation = ({ automationId, projectId }) => ({ id: automationId, projectId, name: 'Routine', enabled: false,
    trigger: { triggerType: 'once', runAt: 1 },
    execution: { mode: 'script', script: 'echo ok', timeoutMs: 120000, workingDirectory: { type: 'automation-storage' } },
    origin: 'agent', createdByThreadId: null, nextRunAt: null, lastRunAt: null, runCount: 0,
    lastRunStatus: null, lastRunThreadId: null, lastError: null, createdAt: 1, updatedAt: 1 });
  const h = harness(t, { rows, legacy: true, rpcReplies: {
    'automations/automations_pause': async ({ input }) => { externalCalls.push(input); return automation(input); },
    'automations/automations_delete': async ({ input }) => { externalCalls.push(input); return { ok: true }; },
  } });
  const root = makeThread('thr_doomed_root');
  rows.push(root);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,external_fingerprint,revision,created_at,updated_at)
    VALUES ('rt_watch','${assistantId}','watcher','proj_test','auto_watch','ready','fp',0,1,1),
      ('rt_ritual','${assistantId}','ritual','proj_test','auto_ritual','ready','fp',0,1,1)`).run();
  h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,thread_id,
    created_at,updated_at,observe_state,observe_revision,idle_due_at)
    VALUES ('wl','${assistantId}','launched-thread','proj_test','hash','linked',?,1,1,'waiting',3,50)`).run(root.id);
  h.db.prepare(`INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,thread_id,state,revision,created_at,updated_at)
    VALUES ('iv','req','hash','proj_test','nonce',?,'open',2,1,1)`).run(root.id);
  const hook = h.dispatchHooks.get('thread.delete_finalize');
  const decision = await hook({ threadId: root.id, projectId: root.projectId });
  assert.deepEqual(decision, { action: 'proceed' });
  const row = h.db.prepare('SELECT root_thread_id,root_start_nonce FROM assistant_profiles WHERE id=?').get(assistantId);
  assert.equal(row.root_thread_id, null);
  assert.equal(row.root_start_nonce, null);
  // Bindings stay tracked — external cleanup is deferred to background reconcile.
  assert.deepEqual(h.db.prepare(`SELECT id,state,automation_id,external_fingerprint FROM assistant_routines ORDER BY id`).all().map(row => ({ ...row })), [
    { id: 'rt_ritual', state: 'waiting_root', automation_id: 'auto_ritual', external_fingerprint: 'fp' },
    { id: 'rt_watch', state: 'ready', automation_id: 'auto_watch', external_fingerprint: 'fp' },
  ]);
  await flush();
  // With the external Automations API unreachable, cleanup kept the binding —
  // and the hook itself ran no external mutation (they were all skipped/failed).
  assert.equal(h.db.prepare('SELECT automation_id FROM assistant_routines WHERE id=?').get('rt_ritual').automation_id, 'auto_ritual');
  assert.deepEqual(externalCalls, []);
  const launch = h.db.prepare('SELECT observe_state,observe_revision,idle_due_at FROM assistant_work_launches WHERE request_id=?').get('wl');
  assert.deepEqual({ ...launch }, { observe_state: 'gone', observe_revision: 4, idle_due_at: null });
  assert.equal(h.db.prepare('SELECT state FROM assistant_interviews WHERE interview_id=?').get('iv').state, 'archived');
  assert.ok(h.invalidate.mock.calls.some(call => JSON.stringify(call.arguments[0]) === JSON.stringify(['today', 'inbox'])));
  const again = await hook({ threadId: 'thr_unknown', projectId: 'proj_test' });
  assert.deepEqual(again, { action: 'proceed' });
});

test('detachDeletedRoot unbinds a gone root and refuses a live one', async t => {
  const rows = [];
  const h = harness(t, { rows, legacy: true });
  const root = makeThread('thr_deleted_root');
  root.deletedAt = 5;
  rows.push(root);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  const detached = await h.call('detachDeletedRoot', { id: assistantId, expectedRootId: root.id });
  assert.equal(detached.ok, true, JSON.stringify(detached));
  assert.equal(h.db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?').get(assistantId).root_thread_id, null);
  const live = makeThread('thr_still_live');
  rows.push(live);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(live.id, assistantId);
  assert.equal((await h.call('detachDeletedRoot', { id: assistantId, expectedRootId: live.id })).code, 'CONFLICT');
  assert.equal((await h.call('detachDeletedRoot', { id: assistantId, expectedRootId: 'thr_other' })).code, 'TARGET_CHANGED');
});

test('deleteProfile refuses when a routine automation was manually repointed to another thread', async t => {
  const record = automationRecord('auto_rep', 'proj_test', { execution: agentExecution('thr_other') });
  const deletes = [];
  const h = harness(t, { legacy: true, rows: [archivedRoot()], rpcReplies: {
    'automations/automations_get': async () => record,
    'automations/automations_delete': async ({ input }) => { deletes.push(input); return { ok: true }; },
  } });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_archived_root', assistantId);
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,external_fingerprint,revision,created_at,updated_at)
    VALUES ('rt_rep','${assistantId}','ritual','proj_test','auto_rep','ready',?,0,1,1)`).run(fingerprint(record));
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFLICT');
  assert.deepEqual(deletes, []);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
  assert.equal(h.db.prepare('SELECT automation_id FROM assistant_routines WHERE id=?').get('rt_rep').automation_id, 'auto_rep');
});

test('deleteProfile refuses while a legacy-bound automation exists (detach first)', async t => {
  const h = harness(t, { legacy: true });
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
    VALUES ('rt_legacy','${assistantId}','legacy','proj_test','auto_legacy','ready',0,1,1)`).run();
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFLICT');
  const automationMutations = h.plugins.callRpc.mock.calls
    .filter(call => call.arguments[0].pluginId === 'automations' && call.arguments[0].method !== 'automations_list');
  assert.deepEqual(automationMutations, []);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
});

test('deleteProfile aborts and preserves local state when the external automation delete fails', async t => {
  const record = automationRecord('auto_del', 'proj_test', { execution: agentExecution('thr_archived_root') });
  const h = harness(t, { legacy: true, rows: [archivedRoot()], rpcReplies: {
    'automations/automations_get': async () => record,
    'automations/automations_pause': async () => { record.enabled = false; return record; },
    'automations/automations_delete': async () => { throw Object.assign(new Error('server error'), { status: 500 }); },
  } });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_archived_root', assistantId);
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,external_fingerprint,revision,created_at,updated_at)
    VALUES ('rt_del','${assistantId}','ritual','proj_test','auto_del','ready',?,0,1,1)`).run(fingerprint(record));
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INTERNAL');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
  const routine = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get('rt_del');
  assert.equal(routine.automation_id, 'auto_del');
});

test('deleteProfile refuses while an autonomous linked work thread is still active', async t => {
  const h = harness(t, { legacy: true });
  h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,thread_id,observe_state,created_at,updated_at)
    VALUES ('wl_active','${assistantId}','launched-thread','proj_test','hash','linked','thr_work','working',1,1)`).run();
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BUSY');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
  h.db.exec("UPDATE assistant_work_launches SET observe_state='settled_idle', settled_at=2 WHERE request_id='wl_active'");
  assert.equal((await h.call('deleteProfile', { id: assistantId, confirm: true })).ok, true);
});

test('deleteProfile retries cleanly after a transient automation delete failure', async t => {
  const record = automationRecord('auto_retry', 'proj_test', { execution: agentExecution('thr_archived_root') });
  let failDelete = true;
  const calls = [];
  let alive = true;
  const h = harness(t, { legacy: true, rows: [archivedRoot()],
    sdk: { projects: { list: async () => [{ id: 'proj_test' }] } },
    rpcReplies: {
    'automations/automations_get': async () => {
      if (!alive) throw Object.assign(new Error('missing'), { status: 404 });
      return record;
    },
    'automations/automations_list': async () => alive ? [record] : [],
    'automations/automations_delete': async ({ input }) => {
      calls.push(input.automationId);
      if (failDelete) throw Object.assign(new Error('server error'), { status: 500 });
      alive = false;
      return { ok: true };
    },
  } });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_archived_root', assistantId);
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,external_fingerprint,revision,created_at,updated_at)
    VALUES ('rt_retry','${assistantId}','ritual','proj_test','auto_retry','ready',?,0,1,1)`).run(fingerprint(record));
  const first = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(first.ok, false);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
  assert.equal(h.db.prepare('SELECT automation_id FROM assistant_routines WHERE id=?').get('rt_retry').automation_id, 'auto_retry');
  // The delete never ran a disable step, so the stored fingerprint still matches and the retry validates.
  assert.equal(record.enabled, true);
  failDelete = false;
  const second = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 0);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_routines').get().n, 0);
  assert.deepEqual(calls, ['auto_retry', 'auto_retry']);
});

test('deleteProfile validates every routine before any external mutation', async t => {
  const record = automationRecord('auto_first', 'proj_test', { execution: agentExecution('thr_archived_root') });
  const mutations = [];
  const h = harness(t, { legacy: true, rows: [archivedRoot()], rpcReplies: {
    'automations/automations_get': async () => record,
    'automations/automations_delete': async ({ input }) => { mutations.push(['delete', input.automationId]); return { ok: true }; },
    'automations/automations_pause': async ({ input }) => { mutations.push(['pause', input.automationId]); return record; },
  } });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run('thr_archived_root', assistantId);
  // The managed ritual sorts before the legacy binding; pass-1 validation must refuse before touching it.
  h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,external_fingerprint,revision,created_at,updated_at)
    VALUES ('rt_1managed','${assistantId}','ritual','proj_test','auto_first','ready',?,0,1,1),
      ('rt_2legacy','${assistantId}','legacy','proj_test','auto_legacy','ready',NULL,0,2,2)`).run(fingerprint(record));
  const result = await h.call('deleteProfile', { id: assistantId, confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFLICT');
  assert.deepEqual(mutations, []);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles').get().n, 1);
  assert.equal(h.db.prepare('SELECT automation_id FROM assistant_routines WHERE id=?').get('rt_1managed').automation_id, 'auto_first');
});
