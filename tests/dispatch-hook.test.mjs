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
  thread: target, attempt: 'start-turn', initiator: 'user', originPluginId: 'bb-assistants',
  experimental_submission: { pluginId: 'bb-assistants', data: { ticket } },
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
  assert.equal(h.answer({ experimental_submission: { pluginId: 'bb-assistants', data: { ticket: 'foreign' } } }), 'reject');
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
  assert.equal(egress.items[0].threadId, target.id);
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

test('hook is synchronous and fails open for ordinary traffic, closed for its own submission', async t => {
  const h = await fixture(t);
  const db = { prepare: () => ({ get: () => { throw Error('db failed'); } }) };
  const hook = dispatchHook(h.bb, db, () => { throw Error('transaction failed'); });
  assert.deepEqual(hook({ ...request, experimental_submission: null }), { action: 'proceed' });
  assert.deepEqual(hook({ ...request, initiator: 'agent', experimental_submission: null }), { action: 'proceed' });
  assert.equal(hook(request).action, 'reject');
});
