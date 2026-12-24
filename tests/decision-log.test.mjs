import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getDecision, listDecisions, pruneDecisions, pruneOperationalTables, recordDecision } from '../decision-log.ts';
import { assistantId, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const now = Date.parse('2026-11-28T02:00:00Z');
const day = 86_400_000;
const policy = { level: 'L1', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true,
  allowedTellThreads: [], egressScope: 'allowlist_and_children', dailyEgressLimit: 20 };
const mutation = (expectedRevision = 0) => ({ requestId: randomUUID(), expectedRevision });
const owner = { assistantId };
const defaults = { ...policy, autonomyRevision: 0, trippedAt: null, trippedReason: null };
const baseDecision = { epoch: 0, action: 'launch', policy: 'budget', outcome: 'rejected', reason: 'Budget exhausted' };

function fixture(t, options) {
  const h = harness(t, { legacy: true, observerOptions: { now: () => now }, ...options });
  return { ...h,
    async rpc(method, input = {}) {
      const result = await h.call(method, input);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.data;
    },
    count(table) { return h.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n; },
  };
}

test('decision log writes JSON, filters by all selectors and paginates deterministically across timestamp ties', async t => {
  const h = fixture(t);
  assert.deepEqual(await h.rpc('decisionList'), { items: [], nextCursor: null });
  const filter = { ...owner, action: 'launch', policy: 'budget', outcome: 'rejected', since: now - day, until: now };
  const log = (id, at, patch = {}) => recordDecision(h.db, { ...baseDecision, ...owner, id, ...patch }, at);
  log('earlier', now - day);
  log('same-b', now);
  log('same-a', now, { ticket: 'submission-secret', claimTicket: 'claim-secret',
    metadata: { notes: ['Ж', null, { ticket: 'submission-secret', claim_ticket: 'claim-secret', nonce: 'form-secret' }] } });
  log('too-new', now + 1);
  log('too-old', now - day - 1);
  log('another-assistant', now, { assistantId: 'thr_other' });
  log('another-action', now, { action: 'egress' });
  log('another-policy', now, { policy: 'quiet_hours' });
  log('another-outcome', now, { outcome: 'deferred' });
  const { items, nextCursor } = await h.rpc('decisionList', { ...filter, limit: 1 });
  assert.deepEqual(items.map(row => row.id), ['same-a']);
  assert.ok(nextCursor);
  log('inserted-between-pages', now, { assistantId: 'thr_other' });
  const next = await h.rpc('decisionList', { ...filter, cursor: nextCursor, limit: 2 });
  assert.deepEqual(next.items.map(row => row.id), ['same-b', 'earlier']);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(listDecisions(h.db, { ...filter, offset: 1, limit: 1 }).items.map(row => row.id), ['same-b']);
  for (const input of [{ ...filter, cursor: '**bad**' }, { ...filter, policy: 'other', cursor: nextCursor }])
    assert.equal((await h.call('decisionList', input)).code, 'INVALID_CONFIG');
  const view = await h.rpc('decisionGet', { decisionId: 'same-a' });
  assert.deepEqual(view, getDecision(h.db, 'same-a'));
  assert.deepEqual(view.metadata, { notes: ['Ж', null, {}] });
  assert.doesNotMatch(JSON.stringify([view, items]), /submission-secret|claim-secret|form-secret/);
  assert.equal(Object.hasOwn(view, 'ticket'), false);
  assert.equal(Object.hasOwn(view, 'claimTicket'), false);
  assert.equal((await h.call('decisionGet', { decisionId: 'absent' })).code, 'NOT_FOUND');
});

test('policy changes, trip reset and global limits require a client caller', async t => {
  const h = fixture(t);
  for (const [method, input] of [['autonomySave', { ...owner, ...policy, level: 'L3', confirm: true }],
    ['autonomyResetTrip', owner], ['globalSettingsSave', { maxParallel: 10, decisionRetentionDays: 7 }]]) {
    const reply = await h.call(method, { ...input, ...mutation() }, { kind: 'plugin', pluginId: 'foreign' });
    assert.equal(reply.code, 'FORBIDDEN');
  }
  assert.equal(h.count('assistant_autonomy_receipts'), 0);
});

test('profile policy uses independent CAS, persistent receipts and audit entries only on changes', async t => {
  const h = fixture(t);
  const input = { ...owner, ...policy, dailyBudget: 9, ...mutation() };
  const saved = await h.rpc('autonomySave', input);
  assert.deepEqual(saved, { ...defaults, dailyBudget: 9, autonomyRevision: 1 });
  assert.equal(h.db.prepare('SELECT profile_revision FROM assistant_profiles').get().profile_revision, 0);
  const stale = await h.call('autonomySave', { ...input, ...mutation() });
  assert.equal(stale.code, 'CONFLICT');
  assert.equal(stale.currentRevision, 1);
  await h.rpc('autonomySave', { ...input, ...mutation(1), dailyBudget: 10 });
  h.reload();
  assert.deepEqual(await h.rpc('autonomySave', input), saved);
  assert.equal((await h.call('autonomySave', { ...input, dailyBudget: 12 })).code, 'CONFLICT');
  const noChange = await h.rpc('autonomySave', { ...input, ...mutation(2), dailyBudget: 10 });
  assert.equal(noChange.autonomyRevision, 2);
  assert.equal(h.count('assistant_autonomy_receipts'), 3);
  const { items } = await h.rpc('decisionList', { ...owner, action: 'config_apply' });
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.policy === 'autonomy_settings' && item.outcome === 'allowed'));
  assert.ok(items.some(item => item.metadata.before.dailyBudget === 3 && item.metadata.after.dailyBudget === 9));
});


test('allowed target threads normalize, save without a Git workspace at L1, and audit before and after', async t => {
  const h = fixture(t);
  h.db.prepare('UPDATE assistant_profiles SET preferences_json=?').run(JSON.stringify({ projectId: 'proj_personal', hostId: null, model: null }));
  assert.equal((await h.rpc('autonomyGet', owner)).availability.status, 'no_git_workspace');
  const input = { ...owner, ...policy, allowedTellThreads: [' thr_orchestrator ', 'thr_orchestrator', 'thr_ops'], ...mutation() };
  const saved = await h.rpc('autonomySave', input);
  assert.deepEqual(saved.allowedTellThreads, ['thr_orchestrator', 'thr_ops']);
  assert.equal(saved.autonomyRevision, 1);
  assert.equal(h.db.prepare('SELECT allowed_tell_threads_json FROM assistant_profiles WHERE id=?').get(assistantId).allowed_tell_threads_json,
    JSON.stringify(['thr_orchestrator', 'thr_ops']));
  const { items } = await h.rpc('decisionList', { ...owner, action: 'config_apply' });
  assert.deepEqual(items[0].metadata.before.allowedTellThreads, []);
  assert.deepEqual(items[0].metadata.after.allowedTellThreads, ['thr_orchestrator', 'thr_ops']);
  for (const allowedTellThreads of [['not_a_thread'], ['thr_bad/id'], ['   ']]) {
    const result = await h.call('autonomySave', { ...input, ...mutation(1), allowedTellThreads });
    assert.ok(result.ok === false, JSON.stringify(result));
  }
});

test('escalation requires confirmation and an available checkout, with exactly one commit in concurrent retries', async t => {
  const root = makeThread('thr_work_root', { projectId: 'proj_actual' });
  const branches = t.mock.fn(async () => ({ checkout: { kind: 'branch', headSha: 'abc' } }));
  const projects = { get: t.mock.fn(async ({ projectId }) => ({ id: projectId, kind: 'standard', gitRemoteUrl: null,
    sources: [{ hostId: 'host_a', isDefault: true }, { hostId: 'host_offline', isDefault: false }] })), branches };
  const rows = [];
  const h = fixture(t, { rows, metadata: new Map([[root.id, { assistantId }]]), sdk: { projects, hosts: { list: async () => [
    { id: 'host_a', status: 'connected', lifecycle: { phase: 'active' } },
    { id: 'host_offline', status: 'disconnected', lifecycle: { phase: 'active' } },
  ] } } });
  const writePlacement = h.db.prepare('UPDATE assistant_profiles SET root_thread_id=?,preferences_json=? WHERE id=?');
  const place = (projectId, hostId, threadId = null) => writePlacement.run(threadId,
    JSON.stringify({ ...profileInput.preferences, projectId, hostId }), assistantId);
  const l2 = { ...owner, ...policy, level: 'L2', ...mutation() };
  assert.equal((await h.call('autonomySave', l2)).code, 'INVALID_CONFIG');
  place('proj_personal', null);
  assert.equal((await h.rpc('autonomyGet', owner)).availability.status, 'no_git_workspace');
  assert.equal((await h.call('autonomySave', { ...l2, confirm: true })).code, 'UNAVAILABLE');
  rows.push(root);
  place('proj_saved', 'host_offline', root.id);
  assert.equal((await h.rpc('autonomyGet', owner)).availability.status, 'no_host');
  place('proj_saved', null, root.id);
  assert.deepEqual((await h.rpc('autonomyGet', owner)).availability, { projectId: 'proj_actual', hostId: 'host_a', status: 'available' });
  assert.equal(projects.get.mock.calls.at(-1).arguments[0].projectId, 'proj_actual');
  assert.equal(branches.mock.calls.at(-1).arguments[0].hostId, 'host_a');
  const promoted = await Promise.all([h.rpc('autonomySave', { ...l2, confirm: true }), h.rpc('autonomySave', { ...l2, confirm: true })]);
  assert.deepEqual(promoted[0], promoted[1]);
  assert.equal(promoted[0].autonomyRevision, 1);
  assert.equal(h.count('assistant_autonomy_receipts'), 1);
  assert.equal(h.count('assistant_decisions'), 1);
  const l3 = { ...l2, level: 'L3', ...mutation(1) };
  assert.equal((await h.call('autonomySave', { ...l3, confirm: false })).code, 'INVALID_CONFIG');
  assert.equal((await h.rpc('autonomySave', { ...l3, confirm: true })).level, 'L3');
  assert.equal((await h.rpc('autonomySave', { ...l2, ...mutation(2) })).level, 'L2');
});

test('a checkout without a base commit is unavailable for promotion', async t => {
  const h = fixture(t, { sdk: { projects: {
    get: async () => ({ kind: 'standard', sources: [{ hostId: 'host_a', isDefault: true }] }),
    branches: async () => ({ checkout: { kind: 'unborn', headSha: null } }),
  }, hosts: { list: async () => [{ id: 'host_a', status: 'connected', lifecycle: { phase: 'active' } }] } } });
  h.db.prepare('UPDATE assistant_profiles SET preferences_json=?').run(JSON.stringify({ ...profileInput.preferences, projectId: 'proj_a' }));
  assert.equal((await h.rpc('autonomyGet', owner)).availability.status, 'no_git_workspace');
  assert.equal((await h.call('autonomySave', { ...owner, ...policy, ...mutation(), level: 'L3', confirm: true })).code, 'UNAVAILABLE');
});

test('autonomyGet uses the profile local day and counts only pending or allowed launch reservations', async t => {
  const h = fixture(t);
  h.db.exec(`UPDATE assistant_profiles SET push_timezone='America/New_York',autonomy_level='L3',
    autonomy_tripped_at=0,autonomy_tripped_reason='Commit detected',autonomy_revision=6`);
  const start = Date.parse('2026-11-27T05:00:00Z');
  const log = (at, patch) => recordDecision(h.db, { ...baseDecision, ...owner, ...patch }, at);
  log(start - 1, { outcome: 'allowed' });
  log(start, { outcome: 'pending' });
  log(now, { outcome: 'allowed' });
  log(now + 1, { outcome: 'allowed' });
  log(now, { outcome: 'deferred' });
  log(now, { outcome: 'rejected' });
  log(now, { action: 'config_apply', outcome: 'allowed' });
  log(now, { assistantId: 'thr_other', outcome: 'allowed' });
  const status = await h.rpc('autonomyGet', owner);
  assert.equal(status.usedToday, 2);
  assert.equal(status.localDayStartMs, start);
  assert.equal(status.timezone, 'America/New_York');
  assert.equal(status.effectiveLevel, 'L1');
  assert.equal(status.level, 'L3');
  assert.equal(status.trippedAt, 0);
  assert.equal(status.trippedReason, 'Commit detected');
  assert.equal(status.autonomyRevision, 6);
});

test('trip reset uses CAS, records the previous trip and replays its receipt after reload', async t => {
  const h = fixture(t);
  h.db.exec(`UPDATE assistant_profiles SET autonomy_level='L2',autonomy_revision=4,
    autonomy_tripped_at=10,autonomy_tripped_reason='Commit detected'`);
  assert.equal((await h.call('autonomyResetTrip', { ...owner, ...mutation(3) })).currentRevision, 4);
  const input = { ...owner, ...mutation(4) };
  const saved = await h.rpc('autonomyResetTrip', input);
  assert.deepEqual(saved, { ...defaults, level: 'L2', autonomyRevision: 5 });
  h.reload();
  assert.deepEqual(await h.rpc('autonomyResetTrip', input), saved);
  assert.deepEqual(await h.rpc('autonomyResetTrip', { ...owner, ...mutation(5) }), saved);
  const { items } = await h.rpc('decisionList', { ...owner, action: 'tripwire', policy: 'trip_reset' });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].metadata, { trippedAt: 10, trippedReason: 'Commit detected' });
});

test('global settings preserve pause and epoch, use CAS and share the receipt namespace', async t => {
  const h = fixture(t);
  assert.deepEqual(await h.rpc('globalSettingsGet'), { paused: false, epoch: 0, pausedAt: null,
    maxParallel: 2, decisionRetentionDays: 30, revision: 0, updatedAt: 0 });
  h.db.exec('UPDATE assistant_global_state SET paused=1,epoch=3,paused_at=10,revision=6');
  const input = { maxParallel: 10, decisionRetentionDays: 7, ...mutation(6) };
  const saved = await h.rpc('globalSettingsSave', input);
  assert.deepEqual(saved, { paused: true, epoch: 3, pausedAt: 10, maxParallel: 10, decisionRetentionDays: 7, revision: 7, updatedAt: now });
  h.reload();
  assert.deepEqual(await h.rpc('globalSettingsSave', input), saved);
  assert.deepEqual(await h.rpc('globalSettingsSave', { ...input, ...mutation(7) }), saved);
  assert.equal((await h.call('globalSettingsSave', { ...input, ...mutation(6) })).currentRevision, 7);
  assert.equal((await h.call('autonomyResetTrip', { ...owner, requestId: input.requestId, expectedRevision: 0 })).code, 'CONFLICT');
  const { items } = await h.rpc('decisionList', { action: 'config_apply', policy: 'global_settings' });
  assert.equal(items.length, 1);
  assert.equal(items[0].epoch, 3);
  assert.equal(items[0].assistantId, null);
});

test('a failed audit insert rolls back the policy and leaves the request retryable with the same ID', async t => {
  const h = fixture(t);
  const input = { ...owner, ...policy, dailyBudget: 4, ...mutation() };
  h.db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON assistant_decisions BEGIN SELECT RAISE(ABORT,'audit test'); END`);
  assert.equal((await h.call('autonomySave', input)).code, 'INTERNAL');
  assert.equal((await h.rpc('autonomyGet', owner)).dailyBudget, 3);
  assert.equal(h.count('assistant_autonomy_receipts'), 0);
  h.db.exec('DROP TRIGGER fail_audit');
  assert.equal((await h.rpc('autonomySave', input)).dailyBudget, 4);
  assert.equal(h.count('assistant_autonomy_receipts'), 1);
});

test('retention sweeps ages and the 20,000-row cap in batches while preserving protected decisions', async t => {
  const h = fixture(t);
  const old = now - 30 * day - 1;
  const log = (id, at, outcome) => recordDecision(h.db, { ...baseDecision, ...owner, id, outcome }, at);
  log('pending', old, 'pending');
  log('deferred', old, 'deferred');
  log('approval-pending', old, 'allowed');
  log('approval-denied', old, 'denied');
  log('boundary', old + 1, 'allowed');
  const approval = h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
    payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,'command','title','{}','hash',?,?,?,?)`);
  approval.run('a1', 'approval-pending', assistantId, 'thr_a', 'nonce1', 'pending', now + 1, old);
  approval.run('a2', 'approval-denied', assistantId, 'thr_b', 'nonce2', 'denied', now + 1, old);
  const bulk = h.db.prepare(`WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<?)
    INSERT INTO assistant_decisions(id,epoch,action,policy,outcome,reason,created_at,updated_at)
    SELECT printf('%s%06d',?,n),0,'launch','test','allowed','',?,? FROM counter`);
  bulk.run(503, 'old-', old, old);
  assert.equal(pruneDecisions(h.db, now), 504);
  assert.equal(h.count('assistant_approvals'), 1);
  assert.doesNotThrow(() => getDecision(h.db, 'boundary'));
  bulk.run(20_501, 'new-', now, now);
  assert.equal(pruneDecisions(h.db, now), 503);
  assert.equal(h.count('assistant_decisions'), 20_002);
  assert.equal(pruneDecisions(h.db, now), 0);
  for (const id of ['pending', 'deferred', 'approval-pending', 'new-000001']) assert.doesNotThrow(() => getDecision(h.db, id));
  for (const id of ['boundary', 'new-020501', 'approval-denied']) assert.throws(() => getDecision(h.db, id), { code: 'NOT_FOUND' });
  assert.deepEqual(h.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('retention honors saved settings on restart', async t => {
  const h = fixture(t);
  const id = recordDecision(h.db, baseDecision, now - 8 * day);
  assert.equal(pruneDecisions(h.db, now), 0);
  await h.rpc('globalSettingsSave', { ...mutation(), maxParallel: 2, decisionRetentionDays: 7 });
  h.reload();
  assert.equal((await h.call('decisionGet', { decisionId: id })).code, 'NOT_FOUND');
});

test('operational pruning sweeps aged receipts and finished ops but never pending ones', async t => {
  const h = fixture(t);
  const routine = h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,state,revision,created_at,updated_at)
    VALUES (?,?,?,'proj_test','ready',0,1,1)`);
  routine.run('rt', assistantId, 'watcher');
  routine.run('rt2', assistantId, 'watcher');
  const op = h.db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,result_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const old = now - 15 * day, recent = now - 2 * day, expired = now - 31 * day;
  op.run('tick/old', 'rt', 'apply', 'h', '{}', 'done', '{}', old, old);
  op.run('tick/expired', 'rt', 'apply', 'h', '{}', 'done', '{}', expired, expired);
  op.run('tick/recent', 'rt', 'apply', 'h', '{}', 'done', '{}', recent, recent);
  op.run('op/pending-old', 'rt', 'apply', 'h', '{}', 'pending', null, old, old);
  op.run('op/uncertain-old', 'rt2', 'apply', 'h', '{}', 'uncertain', null, old, old);
  const receipts = (table, prefix) => {
    const insert = h.db.prepare(`INSERT INTO ${table}(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)`);
    insert.run(prefix + '/old', 'h', '{}', now - 31 * day);
    insert.run(prefix + '/recent', 'h', '{}', recent);
  };
  receipts('assistant_autonomy_receipts', 'ar');
  receipts('assistant_template_receipts', 'tr');
  h.db.prepare('INSERT INTO assistant_watch_receipts(batch_id,payload_hash,assistant_id,created_at) VALUES (?,?,?,?)').run('wr/old', 'h', assistantId, now - 31 * day);
  h.db.prepare('INSERT INTO assistant_watch_receipts(batch_id,payload_hash,assistant_id,created_at) VALUES (?,?,?,?)').run('wr/recent', 'h', assistantId, recent);
  h.db.prepare(`INSERT INTO assistant_inbox_items(id,assistant_id,source,kind,dedupe_key,title,evidence,source_ref_json,importance,status,
    created_at,updated_at,last_seen_at,revision) VALUES ('item_push',?,'assistant','event','push','Push','{}','{}','urgent','open',1,1,1,0)`).run(assistantId);
  const delivery = h.db.prepare(`INSERT INTO assistant_push_deliveries(item_id,item_revision,assistant_id,reason,state,local_day,created_at,updated_at)
    VALUES ('item_push',?,?,'urgent','sent','2026-11-01',?,?)`);
  delivery.run(0, assistantId, now - 31 * day, now - 31 * day);
  delivery.run(1, assistantId, recent, recent);
  pruneOperationalTables(h.db, now);
  const opIds = h.db.prepare('SELECT request_id FROM assistant_routine_ops ORDER BY request_id').all().map(row => row.request_id);
  assert.deepEqual(opIds, ['op/pending-old', 'op/uncertain-old', 'tick/old', 'tick/recent']);
  for (const [table, key] of [['assistant_autonomy_receipts', 'request_id'], ['assistant_template_receipts', 'request_id'],
    ['assistant_watch_receipts', 'batch_id']]) {
    const ids = h.db.prepare(`SELECT ${key} AS id FROM ${table} ORDER BY ${key}`).all().map(row => row.id);
    assert.deepEqual(ids.map(id => id.split('/')[1]), ['recent'], table);
  }
  assert.deepEqual(h.db.prepare('SELECT created_at FROM assistant_push_deliveries ORDER BY created_at').all().map(row => row.created_at), [recent]);
  // A second pass is a no-op and aged pending work still survives.
  pruneOperationalTables(h.db, now);
  assert.equal(h.count('assistant_routine_ops'), 4);
  assert.equal(h.count('assistant_push_deliveries'), 1);
});
