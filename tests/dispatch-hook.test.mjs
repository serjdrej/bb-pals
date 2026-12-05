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
  async function answer(patch = {}) {
    const result = await hook({ ...request, ...patch });
    assert.ok(['proceed', 'reject'].includes(result.action), JSON.stringify(result));
    return result.action;
  }
  return { ...h, seed, answer };
}

test('join-turn does not consume a ticket, and a valid first dispatch consumes it exactly once', async t => {
  const h = await fixture(t), id = h.seed();
  assert.equal(await h.answer({ attempt: 'join-turn' }), 'proceed');
  assert.equal((await h.rpc('decisionGet', { decisionId: id })).outcome, 'pending');
  assert.equal(await h.answer(), 'proceed');
  const allowed = await h.rpc('decisionGet', { decisionId: id });
  assert.equal(allowed.outcome, 'allowed');
  assert.equal(allowed.threadId, target.id);
  assert.equal(await h.answer(), 'reject');
});

test('missing, foreign and expired dispatch tickets follow the submission boundary', async t => {
  const h = await fixture(t);
  assert.equal(await h.answer(), 'reject');
  h.seed();
  assert.equal(await h.answer({ experimental_submission: { pluginId: 'foreign-plugin', data: { ticket } } }), 'proceed');
  assert.equal(await h.answer({ experimental_submission: { pluginId: 'bb-pals', data: { ticket: 'foreign' } } }), 'reject');
  h.advance(ticketTtlMs + 1);
  assert.equal(await h.answer(), 'reject');
});

test('a valid ticket still requires accept-edits, the intended project and a worktree', async t => {
  const h = await fixture(t);
  h.seed();
  for (const patch of [
    { requestedExecution: { permissionMode: 'full' } },
    { environmentIntent: { kind: 'provider', environmentProviderId: 'project-checkout' } },
    { environment: { managed: false, isWorktree: false, isGitRepo: true } },
    { thread: { ...target, projectId: 'proj_other' } },
  ]) assert.equal(await h.answer(patch), 'reject');
  assert.equal(await h.answer({ environment: { managed: true, isWorktree: true, isGitRepo: true,
    workspaceProvisionType: 'managed-worktree' } }), 'proceed');
});

test('capacity changed before dispatch defers the journal entry and frees its reservation', async t => {
  const h = await fixture(t), id = h.seed();
  h.db.exec(`UPDATE assistant_global_state SET max_parallel=1;
    INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,created_at,updated_at,autonomy_level,decision_id)
    SELECT 'already-running',assistant_id,kind,project_id,request_hash,state,created_at,updated_at,autonomy_level,'other-decision'
    FROM assistant_work_launches WHERE request_id='request'`);
  assert.equal(await h.answer(), 'reject');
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
  assert.equal(await h.answer(), 'reject');
  assert.equal(await h.answer({ thread: h.root, experimental_submission: null }), 'proceed');
  assert.equal(await h.answer({ thread: h.root, initiator: 'system', experimental_submission: null, originPluginId: 'automations' }), 'proceed');
  assert.equal(await h.answer({ thread: h.root, experimental_submission: null, originPluginId: 'automations' }), 'reject');
  assert.equal(await h.answer({ experimental_submission: null, originPluginId: 'automations' }), 'proceed');
  h.db.exec("UPDATE assistant_work_launches SET state='linked',observe_state='working',thread_id='thr_target'");
  const autonomous = { experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer({ ...autonomous, initiator: 'agent' }), 'reject');
  assert.equal(await h.answer({ ...autonomous, initiator: 'user', originPluginId: 'automations' }), 'reject');
  assert.equal(await h.answer({ ...autonomous, initiator: 'agent', senderThreadId: h.root.id }), 'reject');
  const egress = await h.rpc('decisionList', { action: 'egress', policy: 'global_pause' });
  assert.ok(egress.items.some(item => item.threadId === target.id && item.metadata.senderThreadId === h.root.id &&
    item.outcome === 'rejected'));
  assert.equal(await h.answer(autonomous), 'proceed');
  h.db.exec("UPDATE assistant_work_launches SET state='submitting',observe_state=NULL,thread_id=NULL; UPDATE assistant_global_state SET paused=0,epoch=1");
  assert.equal(await h.answer(), 'reject');
});

test('egress uses persisted sender identity and logs L0/L1, L2/L3 and paused decisions', async t => {
  const h = await fixture(t), id = h.seed();
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  // Default egressScope is allowlist_and_children: an unrelated target is out of scope on every level.
  for (const level of ['L0', 'L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(await h.answer(tell), 'reject');
  }
  h.db.prepare("UPDATE assistant_profiles SET autonomy_egress_scope='any'").run();
  for (const level of ['L0', 'L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(await h.answer(tell), level < 'L2' ? 'reject' : 'proceed');
  }
  h.db.prepare("UPDATE assistant_work_launches SET state='linked',observe_state='working',thread_id='thr_work' WHERE decision_id=?").run(id);
  assert.equal(await h.answer({ ...tell, senderThreadId: 'thr_work' }), 'proceed');
  assert.equal(await h.answer({ ...tell, thread: h.root }), 'proceed');
  assert.equal(await h.answer({ ...tell, senderThreadId: 'thr_foreign' }), 'proceed');
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(await h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.deepEqual(items.map(({ level, outcome }) => level + '/' + outcome).sort(),
    ['L0/rejected', 'L0/rejected', 'L1/rejected', 'L1/rejected', 'L2/allowed', 'L2/allowed', 'L2/rejected',
      'L3/allowed', 'L3/rejected', 'L3/rejected']);
  assert.ok(items.every(item => item.threadId === target.id && item.assistantId === assistantId));
});


test('L1 tells only allowlisted target threads while pause, L0 and L2 keep their rules', async t => {
  const h = await fixture(t);
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  const set = (level, allowlist) => h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,allowed_tell_threads_json=?')
    .run(level, JSON.stringify(allowlist));
  set('L1', ['thr_target']);
  assert.equal(await h.answer(tell), 'proceed');
  assert.equal(await h.answer({ ...tell, thread: makeThread('thr_unlisted') }), 'reject');
  set('L0', ['thr_target']);
  assert.equal(await h.answer(tell), 'reject');
  set('L2', []);
  assert.equal(await h.answer(tell), 'reject');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_egress_scope='any'").run();
  assert.equal(await h.answer(tell), 'proceed');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_egress_scope='allowlist_and_children'").run();
  set('L1', ['thr_target']);
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(await h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  const byPolicy = policy => items.filter(item => item.policy === policy).map(item => item.outcome);
  assert.deepEqual(byPolicy('thread_tell_allowlist'), ['allowed']);
  assert.deepEqual(byPolicy('global_pause'), ['rejected']);
  assert.deepEqual(byPolicy('thread_tell').sort(), ['rejected', 'rejected']);
  assert.deepEqual(byPolicy('egress_scope').sort(), ['allowed', 'rejected']);
  assert.ok(items.every(item => item.metadata.senderThreadId === h.root.id));
});

test('tripped root senders cannot use thread tells even when the target is allowlisted', async t => {
  const h = await fixture(t);
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  h.db.prepare('UPDATE assistant_profiles SET allowed_tell_threads_json=?').run(JSON.stringify([target.id]));
  for (const level of ['L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,autonomy_tripped_at=?,autonomy_tripped_reason=?')
      .run(level, 10, 'Commit detected');
    assert.equal(await h.answer(tell), 'reject');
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
    assert.equal(await h.answer(tell), 'reject');
  }
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'tripwire' });
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.outcome === 'rejected' && item.threadId === target.id &&
    item.metadata.senderThreadId === 'thr_work'));
});

test('hook keeps manual traffic fast, but fails closed for autonomous traffic and its own submission', async t => {
  const h = await fixture(t);
  const db = { prepare: () => ({ get: () => { throw Error('db failed'); } }) };
  const hook = dispatchHook(h.bb, db, () => { throw Error('transaction failed'); });
  assert.deepEqual(await hook({ ...request, experimental_submission: null }), { action: 'proceed' });
  const rejected = await hook({ ...request, initiator: 'agent', experimental_submission: null });
  assert.equal(rejected.action, 'reject');
  assert.equal((await hook(request)).action, 'reject');
});

test('agent sends fail closed when sender or policy checks cannot be verified', async t => {
  const h = await fixture(t);
  const child = makeThread('thr_unverified_child', { parentThreadId: h.root.id, projectId: target.projectId });
  const tell = senderThreadId => ({ initiator: 'agent', senderThreadId, experimental_submission: null, originPluginId: null });

  h.threads.get.mock.mockImplementationOnce(async () => { throw Object.assign(Error('sdk failed'), { status: 500 }); });
  assert.equal(await h.answer(tell(child.id)), 'reject');

  h.threads.get.mock.mockImplementationOnce(async ({ threadId }) => {
    h.advance(3000);
    const row = h.rows.find(row => row.id === threadId) ?? child;
    return row;
  });
  assert.equal(await h.answer(tell(child.id)), 'reject');

  h.db.exec('UPDATE assistant_global_state SET paused=1');
  for (const senderThreadId of [h.root.id, child.id]) {
    const breakingDb = { prepare: (...args) => {
      if (String(args[0]).includes('assistant_global_state')) throw Error('db failed');
      return h.db.prepare(...args);
    } };
    const hook = dispatchHook(h.bb, breakingDb, fn => fn());
    assert.equal((await hook({ ...request, thread: target, initiator: 'agent', senderThreadId,
      experimental_submission: null, originPluginId: null })).action, 'reject');
  }
});

test('join-turn enforces L0/L1 egress and pause while a manual join stays free', async t => {
  const h = await fixture(t);
  const tell = { attempt: 'join-turn', initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null };
  for (const level of ['L0', 'L1', 'L2']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(await h.answer(tell), 'reject');
  }
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L2',autonomy_egress_scope='any'").run();
  assert.equal(await h.answer(tell), 'proceed');
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(await h.answer(tell), 'reject');
  assert.equal(await h.answer({ ...tell, initiator: 'user', senderThreadId: null }), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected' });
  assert.equal(items.length, 4);
});

test('a queued batch checks each sender and origin despite mixed dispatch summaries', async t => {
  const h = await fixture(t);
  h.db.exec("UPDATE assistant_profiles SET autonomy_level='L1'");
  const human = { initiator: 'user', senderThreadId: null, originPluginId: null };
  const agent = senderThreadId => ({ initiator: 'agent', senderThreadId, originPluginId: null });
  const queued = { attempt: 'join-turn', initiator: 'mixed', senderThreadId: 'mixed', originPluginId: 'mixed', experimental_submission: null };
  assert.equal(await h.answer({ ...queued, queuedMessages: [human, agent('thr_other'), agent(h.root.id)] }), 'reject');
  assert.equal(await h.answer({ ...queued, initiator: 'agent', queuedMessages: [agent('thr_other'), agent(h.root.id)] }), 'reject');
  assert.equal(await h.answer({ ...queued, queuedMessages: [human, agent('thr_other')] }), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected' });
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.metadata.senderThreadId === h.root.id));

  h.db.exec('UPDATE assistant_global_state SET paused=1');
  const automation = { ...human, originPluginId: 'automations' };
  assert.equal(await h.answer({ ...queued, thread: h.root, queuedMessages: [human, automation] }), 'reject');
  assert.equal(await h.answer({ ...queued, thread: h.root, queuedMessages: [human] }), 'proceed');
  const paused = await h.rpc('decisionList', { action: 'egress', outcome: 'rejected', policy: 'global_pause' });
  assert.equal(paused.items[0].metadata.originPluginId, 'automations');
});

test('a bash-spawned child inherits its ancestor binding: blocked on L0/L1, scoped on L2', async t => {
  const h = await fixture(t);
  const child = makeThread('thr_bash_child', { parentThreadId: h.root.id, projectId: target.projectId });
  h.rows.push(child);
  const tell = { initiator: 'agent', senderThreadId: child.id, experimental_submission: null, originPluginId: null };
  for (const level of ['L0', 'L1']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.equal(await h.answer(tell), 'reject');
  }
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L2'").run();
  assert.equal(await h.answer(tell), 'reject');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_egress_scope='any'").run();
  assert.equal(await h.answer(tell), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.equal(items.length, 4);
  assert.ok(items.every(item => item.metadata.senderThreadId === child.id && item.assistantId === assistantId));
});

test('genealogy resolves through up to four hops and stops at foreign chains', async t => {
  const h = await fixture(t);
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L2',autonomy_egress_scope='any'").run();
  let parent = h.root.id;
  const chain = [];
  for (let index = 0; index < 4; index++) {
    const link = makeThread('thr_chain_' + index, { parentThreadId: parent, projectId: target.projectId });
    h.rows.push(link);
    chain.push(link);
    parent = link.id;
  }
  const tell = senderThreadId => ({ initiator: 'agent', senderThreadId, experimental_submission: null, originPluginId: null });
  assert.equal(await h.answer(tell(chain[3].id)), 'proceed');
  const fifth = makeThread('thr_chain_4', { parentThreadId: chain[3].id, projectId: target.projectId });
  h.rows.push(fifth);
  assert.equal(await h.answer(tell(fifth.id)), 'reject');
  const orphan = makeThread('thr_orphan_child', { parentThreadId: 'thr_never_seen', projectId: target.projectId });
  h.rows.push(orphan);
  assert.equal(await h.answer(tell(orphan.id)), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.equal(items.length, 1);
  assert.equal(items[0].metadata.senderThreadId, chain[3].id);
});

test('egress scope project allows same-project targets only on L2/L3', async t => {
  const h = await fixture(t);
  const sameProject = makeThread('thr_same_project', { projectId: h.root.projectId });
  const tell = thread => ({ initiator: 'agent', senderThreadId: h.root.id, thread, experimental_submission: null, originPluginId: null });
  const otherProject = makeThread('thr_other_project', { projectId: 'proj_elsewhere' });
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L2',autonomy_egress_scope='project'").run();
  assert.equal(await h.answer(tell(sameProject)), 'proceed');
  assert.equal(await h.answer(tell(otherProject)), 'reject');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L1'").run();
  assert.equal(await h.answer(tell(sameProject)), 'reject');
});

test('the daily egress limit rejects elevated sends once exhausted', async t => {
  const h = await fixture(t);
  const tell = { initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null };
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any',autonomy_daily_egress_limit=2").run();
  assert.equal(await h.answer(tell), 'proceed');
  assert.equal(await h.answer(tell), 'proceed');
  assert.equal(await h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_budget' });
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, 'rejected');
});

test('bot-to-bot ping-pong stops after consecutive tells without human activity', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_other_pal', { projectId: target.projectId });
  h.rows.push(other);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,autonomy_egress_scope) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_other', 'Other', 'SOP', '{}', 1, other.id, 'L3', 'any');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any' WHERE id=?").run(assistantId);
  const toOther = { initiator: 'agent', senderThreadId: h.root.id, thread: other, experimental_submission: null, originPluginId: null };
  const toRoot = { initiator: 'agent', senderThreadId: other.id, thread: h.root, experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer(toOther), 'proceed');
  assert.equal(await h.answer(toRoot), 'proceed');
  assert.equal(await h.answer(toOther), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, 'rejected');
});

test('the first reply of a bot pair is free; the loop guard trips on the next same-direction tell', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_reply_pal', { projectId: target.projectId });
  h.rows.push(other);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,autonomy_egress_scope) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_reply', 'Reply', 'SOP', '{}', 1, other.id, 'L3', 'any');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any' WHERE id=?").run(assistantId);
  const toOther = { initiator: 'agent', senderThreadId: h.root.id, thread: other, experimental_submission: null, originPluginId: null };
  const toRoot = { initiator: 'agent', senderThreadId: other.id, thread: h.root, experimental_submission: null, originPluginId: null };
  // Regression: the first B→A reply must not trip the loop guard even after two A→B tells,
  // because the reply direction itself has no prior tells.
  assert.equal(await h.answer(toOther), 'proceed');
  assert.equal(await h.answer(toOther), 'proceed');
  assert.equal(await h.answer(toRoot), 'proceed');
  // The accumulated exchange (forward > 0, backward > 0, total >= maxConsecutiveBotTells)
  // makes the next A→B tell a loop.
  assert.equal(await h.answer(toOther), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, 'rejected');
  assert.equal(items[0].threadId, other.id);
  assert.equal(items[0].metadata.senderThreadId, h.root.id);
  assert.equal(items[0].metadata.targetAssistantId, 'asst_reply');
  const allowed = await h.rpc('decisionList', { action: 'egress', outcome: 'allowed' });
  assert.equal(allowed.items.length, 3);
  assert.ok(allowed.items.some(item => item.threadId === h.root.id && item.metadata.senderThreadId === other.id &&
    item.metadata.targetAssistantId === assistantId));
});

test('a direct child thread is tellable on L1+ but not on L0, tripped or paused', async t => {
  const h = await fixture(t);
  const child = makeThread('thr_own_child', { parentThreadId: h.root.id, projectId: h.root.projectId });
  const tell = { initiator: 'agent', senderThreadId: h.root.id, thread: child, experimental_submission: null, originPluginId: null };
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L0'").run();
  assert.equal(await h.answer(tell), 'reject');
  for (const level of ['L1', 'L2', 'L3']) {
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,autonomy_tripped_at=NULL').run(level);
    assert.equal(await h.answer(tell), 'proceed');
  }
  h.db.prepare("UPDATE assistant_profiles SET autonomy_tripped_at=10,autonomy_tripped_reason='Commit detected'").run();
  assert.equal(await h.answer(tell), 'reject');
  h.db.prepare('UPDATE assistant_profiles SET autonomy_tripped_at=NULL,autonomy_tripped_reason=NULL').run();
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal(await h.answer(tell), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'thread_tell_child' });
  assert.equal(items.filter(item => item.outcome === 'allowed').length, 3);
});

test('one-way bot notifications do not trigger egress_loop', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_digest_pal', { projectId: target.projectId });
  h.rows.push(other);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,autonomy_egress_scope) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_digest', 'Digest', 'SOP', '{}', 1, other.id, 'L3', 'any');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any' WHERE id=?").run(assistantId);
  const toOther = { initiator: 'agent', senderThreadId: h.root.id, thread: other, experimental_submission: null, originPluginId: null };
  for (let index = 0; index < 4; index++) assert.equal(await h.answer(toOther), 'proceed');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 0);
});

test('bot ping-pong is caught through child threads and human activity resets it', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_child_pal', { projectId: target.projectId });
  const otherChild = makeThread('thr_child_pal_work', { parentThreadId: other.id, projectId: target.projectId });
  const rootChild = makeThread('thr_root_child_work', { parentThreadId: h.root.id, projectId: target.projectId });
  h.rows.push(other, otherChild, rootChild);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,autonomy_egress_scope) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_child', 'Other', 'SOP', '{}', 1, other.id, 'L3', 'any');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any' WHERE id=?").run(assistantId);
  const toOtherChild = { initiator: 'agent', senderThreadId: h.root.id, thread: otherChild, experimental_submission: null, originPluginId: null };
  const toRootChild = { initiator: 'agent', senderThreadId: other.id, thread: rootChild, experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer(toOtherChild), 'proceed');
  assert.equal(await h.answer(toRootChild), 'proceed');
  assert.equal(await h.answer(toOtherChild), 'reject');
  const loop = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(loop.items.length, 1);
  const allowed = await h.rpc('decisionList', { action: 'egress', outcome: 'allowed' });
  assert.ok(allowed.items.some(item => item.metadata.targetAssistantId === 'asst_child'));

  h.db.exec("DELETE FROM assistant_decisions WHERE action='egress'");
  assert.equal(await h.answer(toOtherChild), 'proceed');
  assert.equal(await h.answer(toRootChild), 'proceed');
  assert.equal(await h.answer({ thread: otherChild, initiator: 'user', senderThreadId: null, experimental_submission: null, originPluginId: null }), 'proceed');
  assert.equal(await h.answer(toOtherChild), 'proceed');
});

test('a rejected queued batch does not burn the daily egress budget', async t => {
  const h = await fixture(t);
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any',autonomy_daily_egress_limit=1").run();
  const agent = { initiator: 'agent', senderThreadId: h.root.id, originPluginId: null };
  const queued = { thread: target, attempt: 'join-turn', initiator: 'mixed', senderThreadId: 'mixed', originPluginId: 'mixed',
    experimental_submission: null, queuedMessages: [agent, agent] };
  assert.equal(await h.answer(queued), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.equal(items.filter(item => item.outcome === 'allowed').length, 0);
  assert.equal(items.filter(item => item.policy === 'egress_budget' && item.outcome === 'rejected').length, 1);
  assert.equal(await h.answer({ initiator: 'agent', senderThreadId: h.root.id, experimental_submission: null, originPluginId: null }), 'proceed');
});

test('L1 allowlisted pals get a free first reply and then the loop guard trips', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_l1_peer', { projectId: target.projectId });
  h.rows.push(other);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,allowed_tell_threads_json) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_l1_peer', 'Peer', 'SOP', '{}', 1, other.id, 'L1', '[]');
  h.db.prepare('UPDATE assistant_profiles SET allowed_tell_threads_json=? WHERE id=?')
    .run(JSON.stringify([h.root.id]), 'asst_l1_peer');
  h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,allowed_tell_threads_json=? WHERE id=?').run('L1', JSON.stringify([other.id]), assistantId);
  const toOther = { initiator: 'agent', senderThreadId: h.root.id, thread: other, experimental_submission: null, originPluginId: null };
  const toRoot = { initiator: 'agent', senderThreadId: other.id, thread: h.root, experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer(toOther), 'proceed');
  const second = await h.answer(toRoot);
  assert.equal(second, 'proceed');
  assert.equal(await h.answer(toOther), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, 'rejected');
  assert.equal(items[0].metadata.targetAssistantId, 'asst_l1_peer');
});

test('intervening tells to other threads do not wash a bot pair out of the loop window', async t => {
  const h = await fixture(t);
  const peer = makeThread('thr_busy_peer', { projectId: target.projectId });
  const bystander = makeThread('thr_bystander', { projectId: target.projectId });
  h.rows.push(peer, bystander);
  const insert = h.db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,
    root_thread_id,autonomy_level,autonomy_egress_scope) VALUES (?,?,?,?,?,?,?,?)`);
  insert.run('asst_busy_peer', 'Peer', 'SOP', '{}', 1, peer.id, 'L3', 'any');
  insert.run('asst_bystander', 'Bystander', 'SOP', '{}', 1, bystander.id, 'L3', 'any');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any',autonomy_daily_egress_limit=200 WHERE id=?")
    .run(assistantId);
  const tell = (senderThreadId, thread) => ({ initiator: 'agent', senderThreadId, thread,
    experimental_submission: null, originPluginId: null });
  assert.equal(await h.answer(tell(h.root.id, peer)), 'proceed');
  assert.equal(await h.answer(tell(peer.id, h.root)), 'proceed');
  for (let index = 0; index < 25; index++) assert.equal(await h.answer(tell(h.root.id, bystander)), 'proceed');
  // 25 unrelated tells pushed the pair rows far past any global cutoff, yet the
  // pair-scoped query still sees the A→B / B→A exchange and trips the guard.
  assert.equal(await h.answer(tell(h.root.id, peer)), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 1);
  assert.equal(items[0].metadata.targetAssistantId, 'asst_busy_peer');
});

test('manual sends never hit the SDK and an all-proceed batch opens no write transaction', async t => {
  const h = await fixture(t);
  const manual = { thread: makeThread('thr_manual_ping'), initiator: 'user', senderThreadId: null,
    originPluginId: null, experimental_submission: null };
  let transactions = 0;
  const hook = dispatchHook(h.bb, h.db, fn => { transactions += 1; return fn(); });
  const before = h.threads.get.mock.callCount();
  assert.equal((await hook(manual)).action, 'proceed');
  assert.equal((await hook({ ...manual, queuedMessages: [
    { initiator: 'user', senderThreadId: null, originPluginId: null },
    { initiator: 'system', senderThreadId: null, originPluginId: null },
  ] })).action, 'proceed');
  assert.equal(transactions, 0);
  assert.equal(h.threads.get.mock.callCount(), before);
});

test('the cold-path deadline is shared across ancestor lookups', async t => {
  const h = await fixture(t);
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L3',autonomy_egress_scope='any'").run();
  const middle = makeThread('thr_deadline_mid', { parentThreadId: h.root.id, projectId: target.projectId });
  const child = makeThread('thr_deadline_child', { parentThreadId: middle.id, projectId: target.projectId });
  h.rows.push(middle, child);
  // Each ancestor lookup burns 1300ms; the second call crosses the shared 2500ms
  // budget, so the chain is unresolved rather than proven external or bound.
  h.threads.get.mock.mockImplementation(async ({ threadId }) => {
    h.advance(1300);
    return h.rows.find(row => row.id === threadId);
  });
  const tell = { initiator: 'agent', senderThreadId: child.id, thread: target,
    experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer(tell), 'reject');
});

test('a thread read failure before warm rejects our own ticket submission fail-closed', async t => {
  const h = await fixture(t);
  h.seed();
  const evil = { ...request };
  Object.defineProperty(evil, 'thread', { get() { throw Error('thread read exploded'); } });
  const result = await h.dispatchHooks.get('message.dispatch')(evil);
  assert.equal(result.action, 'reject');
});

test('a policy failure rejects unknown or mixed initiators fail-closed', async t => {
  const h = await fixture(t);
  const db = { prepare: () => ({ get: () => { throw Error('db failed'); } }) };
  const hook = dispatchHook(h.bb, db, () => { throw Error('transaction failed'); });
  assert.equal((await hook({ ...request, initiator: 'mixed', experimental_submission: null })).action, 'reject');
  const human = { initiator: 'user', senderThreadId: null, originPluginId: null };
  const agent = { initiator: 'agent', senderThreadId: 'thr_other', originPluginId: null };
  assert.equal((await hook({ ...request, initiator: 'mixed', experimental_submission: null,
    queuedMessages: [human, agent] })).action, 'reject');
  assert.equal((await hook({ ...request, experimental_submission: null, queuedMessages: [human] })).action, 'proceed');
});

test('intervening unrelated tells do not evict a bot pair exchange from the loop guard', async t => {
  const h = await fixture(t);
  const other = makeThread('thr_evict_pal', { projectId: target.projectId });
  h.rows.push(other);
  h.db.prepare('INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,root_thread_id,autonomy_level,allowed_tell_threads_json) VALUES (?,?,?,?,?,?,?,?)')
    .run('asst_evict', 'Other', 'SOP', '{}', 1, other.id, 'L1', JSON.stringify([h.root.id]));
  h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?,allowed_tell_threads_json=? WHERE id=?')
    .run('L1', JSON.stringify([other.id]), assistantId);
  const toOther = { initiator: 'agent', senderThreadId: h.root.id, thread: other, experimental_submission: null, originPluginId: null };
  const toRoot = { initiator: 'agent', senderThreadId: other.id, thread: h.root, experimental_submission: null, originPluginId: null };
  assert.equal(await h.answer(toOther), 'proceed');
  assert.equal(await h.answer(toRoot), 'proceed');
  // 205 newer tells from Pal A to an unrelated external thread must not push the exchange out of the window scan.
  h.advance(1000);
  const external = makeThread('thr_unrelated_external', { projectId: target.projectId });
  for (let index = 0; index < 205; index++)
    recordDecision(h.db, { assistantId, epoch: 0, action: 'egress', level: 'L1', policy: 'thread_tell_allowlist',
      outcome: 'allowed', reason: 'unrelated', threadId: external.id, metadata: { senderThreadId: h.root.id } }, h.now());
  assert.equal(await h.answer(toOther), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress', policy: 'egress_loop' });
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, 'rejected');
});

test('a confirmed depth-4 external chain proceeds while depth-5 stays unresolved', async t => {
  const h = await fixture(t);
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level='L2',autonomy_egress_scope='any'").run();
  let parent = null;
  const chain = [];
  for (let index = 0; index < 5; index++) {
    const link = makeThread('thr_ext_' + index, { parentThreadId: parent, projectId: target.projectId });
    h.rows.push(link);
    chain.push(link);
    parent = link.id;
  }
  const tell = senderThreadId => ({ initiator: 'agent', senderThreadId, experimental_submission: null, originPluginId: null });
  // chain[4] → chain[3] → chain[2] → chain[1] → chain[0](root): exactly four hops to a confirmed external root.
  assert.equal(await h.answer(tell(chain[4].id)), 'proceed');
  const sixth = makeThread('thr_ext_5', { parentThreadId: chain[4].id, projectId: target.projectId });
  h.rows.push(sixth);
  assert.equal(await h.answer(tell(sixth.id)), 'reject');
  const { items } = await h.rpc('decisionList', { action: 'egress' });
  assert.equal(items.length, 0);
});
