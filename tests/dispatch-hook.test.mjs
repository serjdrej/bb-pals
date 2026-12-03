import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchHook, ticketTtlMs } from '../dispatch-hook.ts';
import { recordDecision } from '../decision-log.ts';
import { assistantId } from './fixtures.mjs';
import { autonomyFixture, makeThread } from './server-fixture.mjs';

const target = makeThread('thr_target');
const ticket = 'dispatch-ticket-123456';
const claim = 'claim-ticket-123456';
const request = {
  thread: target, attempt: 'start-turn', initiator: 'user', originPluginId: 'bb-pals',
  experimental_submission: { pluginId: 'bb-pals', data: { ticket } },
  environment: null, environmentIntent: { kind: 'provider', environmentProviderId: 'git-worktree' },
  requestedExecution: { permissionMode: 'accept-edits' },
};

async function fixture(t) {
  const h = await autonomyFixture(t);
  const seed = (patch = {}) => {
    const id = recordDecision(h.db, { assistantId, epoch: 0, action: 'launch', level: 'L2', policy: 'admission',
      outcome: 'pending', reason: 'Test', ticket, claimTicket: claim, ...patch }, h.now());
    h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,created_at,
      updated_at,autonomy_level,decision_id,claim_ticket) VALUES ('request',?,'launched-thread',?,'hash','submitting',?,?,'L2',?,?)`)
      .run(assistantId, target.projectId, h.now(), h.now(), id, claim);
    return id;
  };
  const hook = h.dispatchHooks.get('message.dispatch');
  function answer(patch = {}) {
    const result = hook({ ...request, ...patch });
    assert.ok(['proceed', 'reject'].includes(result.action), JSON.stringify(result));
    return result.action;
  }
  return { ...h, seed, answer };
}

test('join-turn does not consume a ticket, and a valid first dispatch consumes it exactly once', async t => {
  const h = await fixture(t), id = h.seed();
  assert.equal(h.answer({ attempt: 'join-turn' }), 'proceed');
  assert.equal((await h.rpc('decisionGet', { decisionId: id })).outcome, 'pending');
  assert.equal(h.answer(), 'proceed');
  const allowed = await h.rpc('decisionGet', { decisionId: id });
  assert.equal(allowed.outcome, 'allowed');
  assert.equal(allowed.threadId, target.id);
  assert.equal(h.answer(), 'reject');
});

test('missing, foreign and expired dispatch tickets follow the submission boundary', async t => {
  const h = await fixture(t);
  assert.equal(h.answer(), 'reject');
  h.seed();
  assert.equal(h.answer({ experimental_submission: { pluginId: 'foreign-plugin', data: { ticket } } }), 'proceed');
  assert.equal(h.answer({ experimental_submission: { pluginId: 'bb-pals', data: { ticket: 'foreign' } } }), 'reject');
  h.advance(ticketTtlMs + 1);
  assert.equal(h.answer(), 'reject');
});

test('a valid ticket still requires accept-edits, the intended project and a worktree', async t => {
  const h = await fixture(t);
  h.seed();
  for (const patch of [
    { requestedExecution: { permissionMode: 'full' } },
    { environmentIntent: { kind: 'provider', environmentProviderId: 'project-checkout' } },
    { environment: { managed: false, isWorktree: false, isGitRepo: true } },
    { thread: { ...target, projectId: 'proj_other' } },
  ]) assert.equal(h.answer(patch), 'reject');
  assert.equal(h.answer({ environment: { managed: true, isWorktree: true, isGitRepo: true,
    workspaceProvisionType: 'managed-worktree' } }), 'proceed');
});

test('capacity changed before dispatch defers the journal entry and frees its reservation', async t => {
  const h = await fixture(t), id = h.seed();
  h.db.exec(`UPDATE assistant_global_state SET max_parallel=1;
    INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,created_at,updated_at,autonomy_level,decision_id)
    SELECT 'already-running',assistant_id,kind,project_id,request_hash,state,created_at,updated_at,autonomy_level,'other-decision'
    FROM assistant_work_launches WHERE request_id='request'`);
  assert.equal(h.answer(), 'reject');
  const decision = await h.rpc('decisionGet', { decisionId: id });
  assert.equal(decision.outcome, 'deferred');
  assert.equal(decision.policy, 'parallel_limit');
  assert.equal(decision.deferredUntil, null);
  assert.equal(h.launchRow(id).state, 'failed');
});

test('pause or a changed epoch revokes autonomous tickets while manual and system messages proceed', async t => {
  const h = await fixture(t);
  h.seed();
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(h.answer(), 'reject');
  assert.equal(h.answer({ thread: h.root, experimental_submission: null }), 'proceed');
  assert.equal(h.answer({ thread: h.root, initiator: 'system', experimental_submission: null, originPluginId: 'automations' }), 'proceed');
  assert.equal(h.answer({ thread: h.root, experimental_submission: null, originPluginId: 'automations' }), 'reject');
  assert.equal(h.answer({ experimental_submission: null, originPluginId: 'automations' }), 'proceed');
  h.db.exec("UPDATE assistant_work_launches SET state='linked',observe_state='working',thread_id='thr_target'");
  const autonomous = { experimental_submission: null, originPluginId: null };
  assert.equal(h.answer({ ...autonomous, initiator: 'agent' }), 'reject');
  assert.equal(h.answer({ ...autonomous, initiator: 'user', originPluginId: 'automations' }), 'reject');
  assert.equal(h.answer({ ...autonomous, initiator: 'agent', senderThreadId: h.root.id }), 'reject');
  const egress = await h.rpc('decisionList', { action: 'egress', policy: 'global_pause' });
  assert.ok(egress.items.some(item => item.threadId === target.id && item.metadata.senderThreadId === h.root.id &&
    item.outcome === 'rejected'));
  assert.equal(h.answer(autonomous), 'proceed');
  h.db.exec("UPDATE assistant_work_launches SET state='submitting',observe_state=NULL,thread_id=NULL; UPDATE assistant_global_state SET paused=0,epoch=1");
  assert.equal(h.answer(), 'reject');
});

test('egress uses persisted sender identity and logs L0/L1, L2/L3 and paused decisions', async t => {
  const h = await fixture(t), id = h.seed();
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  for (const level of ['L0', 'L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(h.answer(tell), level < 'L2' ? 'reject' : 'proceed');
  }
  h.db.prepare("UPDATE assistant_work_launches SET state='linked',observe_state='working',thread_id='thr_work' WHERE decision_id=?").run(id);
  assert.equal(h.answer({ ...tell, senderThreadId: 'thr_work' }), 'proceed');
  assert.equal(h.answer({ ...tell, thread: h.root }), 'proceed');
  assert.equal(h.answer({ ...tell, senderThreadId: 'thr_foreign' }), 'proceed');
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.deepEqual(items.map(({ level, outcome }) => level + '/' + outcome).sort(),
    ['L0/rejected', 'L1/rejected', 'L2/allowed', 'L2/allowed', 'L3/allowed', 'L3/rejected']);
  assert.ok(items.every(item => item.threadId === target.id && item.assistantId === assistantId));
});


test('L1 tells only allowlisted target threads while pause, L0 and L2 keep their rules', async t => {
  const h = await fixture(t);
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  const set = (level, allowlist) => h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,allowed_tell_threads_json=?')
    .run(level, JSON.stringify(allowlist));
  set('L1', ['thr_target']);
  assert.equal(h.answer(tell), 'proceed');
  assert.equal(h.answer({ ...tell, thread: makeThread('thr_unlisted') }), 'reject');
  set('L0', ['thr_target']);
  assert.equal(h.answer(tell), 'reject');
  set('L2', []);
  assert.equal(h.answer(tell), 'proceed');
  set('L1', ['thr_target']);
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  const byPolicy = policy => items.filter(item => item.policy === policy).map(item => item.outcome);
  assert.deepEqual(byPolicy('thread_tell_allowlist'), ['allowed']);
  assert.deepEqual(byPolicy('global_pause'), ['rejected']);
  assert.deepEqual(byPolicy('thread_tell').sort(), ['allowed', 'rejected', 'rejected']);
  assert.ok(items.every(item => item.metadata.senderThreadId === h.root.id));
});

test('tripped root senders cannot use thread tells even when the target is allowlisted', async t => {
  const h = await fixture(t);
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  h.db.prepare('UPDATE assistant_profiles SET allowed_tell_threads_json=?').run(JSON.stringify([target.id]));
  for (const level of ['L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,autonomy_tripped_at=?,autonomy_tripped_reason=?')
      .run(level, 10, 'Commit detected');
    assert.equal(h.answer(tell), 'reject');
  }
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'tripwire' });
  assert.equal(items.length, 3);
  assert.ok(items.every(item => item.outcome === 'rejected' && item.threadId === target.id &&
    item.reason === 'Autonomy was restricted after a worktree check.'));
});

test('tripped work-launch senders cannot use thread tells even when the target is allowlisted', async t => {
  const h = await fixture(t), id = h.seed();
  const tell = { initiator: 'agent', senderThreadId: 'thr_work', experimental_submission: null, originPluginId: null };
  h.db.prepare('UPDATE assistant_profiles SET allowed_tell_threads_json=?').run(JSON.stringify([target.id]));
  for (const level of ['L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    h.db.prepare(`UPDATE assistant_work_launches SET state='linked',observe_state='working',thread_id='thr_work',
      autonomy_level=?,guard_state='tripped',guard_checked_at=? WHERE decision_id=?`).run(level, 20, id);
    assert.equal(h.answer(tell), 'reject');
  }
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'tripwire' });
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.outcome === 'rejected' && item.threadId === target.id &&
    item.metadata.senderThreadId === 'thr_work'));
});

test('hook is synchronous and fails open for ordinary traffic, closed for its own submission', async t => {
  const h = await fixture(t);
  const db = { prepare: () => ({ get: () => { throw Error('db failed'); } }) };
  const hook = dispatchHook(h.bb, db, () => { throw Error('transaction failed'); });
  assert.deepEqual(hook({ ...request, experimental_submission: null }), { action: 'proceed' });
  assert.deepEqual(hook({ ...request, initiator: 'agent', experimental_submission: null }), { action: 'proceed' });
  assert.equal(hook(request).action, 'reject');
});

test('join-turn enforces L0/L1 egress and pause while a manual join stays free', async t => {
  const h = await fixture(t);
  const tell = { attempt: 'join-turn', initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null };
  for (const level of ['L0', 'L1', 'L2']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(h.answer(tell), level === 'L2' ? 'proceed' : 'reject');
  }
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(h.answer(tell), 'reject');
  assert.equal(h.answer({ ...tell, initiator: 'user', senderThreadId: null }), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected' });
  assert.equal(items.length, 3);
});

test('a queued batch checks each sender and origin despite mixed dispatch summaries', async t => {
  const h = await fixture(t);
  h.db.exec("UPDATE assistant_profiles SET autonomy_level='L1'");
  const human = { initiator: 'user', senderThreadId: null, originPluginId: null };
  const agent = senderThreadId => ({ initiator: 'agent', senderThreadId, originPluginId: null });
  const queued = { attempt: 'join-turn', initiator: 'mixed', senderThreadId: 'mixed', originPluginId: 'mixed', experimental_submission: null };
  assert.equal(h.answer({ ...queued, queuedMessages: [human, agent('thr_other'), agent(h.root.id)] }), 'reject');
  assert.equal(h.answer({ ...queued, initiator: 'agent', queuedMessages: [agent('thr_other'), agent(h.root.id)] }), 'reject');
  assert.equal(h.answer({ ...queued, queuedMessages: [human, agent('thr_other')] }), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected' });
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.metadata.senderThreadId === h.root.id));

  h.db.exec('UPDATE assistant_global_state SET paused=1');
  const automation = { ...human, originPluginId: 'automations' };
  assert.equal(h.answer({ ...queued, thread: h.root, queuedMessages: [human, automation] }), 'reject');
  assert.equal(h.answer({ ...queued, thread: h.root, queuedMessages: [human] }), 'proceed');
  const paused = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected', policy: 'global_pause' });
  assert.equal(paused.items[0].metadata.originPluginId, 'automations');
});
