import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import { localDayStartMs } from '../autonomy-policy.ts';
import { recordDecision } from '../decision-log.ts';
import { writeInboxItem } from '../inbox-service.ts';
import { attentionBadge } from '../ui-logic.ts';
import { autonomyToolNames as tools } from '../work-roles.ts';
import { architectRitual, assistantId, profileInput } from './fixtures.mjs';
import { autonomyFixture, flush, harness, makeThread } from './server-fixture.mjs';

const now = Date.parse('2026-11-27T10:00:00Z');
const day = 86_400_000;
const other = 'thr_other';

function fixture(t, params = {}) {
  const h = harness(t, { legacy: true, observerOptions: { now: () => now }, ...params });
  async function rpc(method, input = {}) {
    const result = await h.call(method, z.json().parse(input));
    assert.ok(result.ok, JSON.stringify(result));
    return z.json().parse(result.data);
  }
  return { ...h, rpc };
}

function addLaunch(db, threadId, { owner = assistantId, level = null, observe = 'working', settledAt = null,
  guard = null, pr = null, at = now, decisionId = null } = {}) {
  const id = randomUUID();
  db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,
    thread_id,observe_state,settled_at,autonomy_level,guard_state,pr_json,created_at,updated_at,decision_id,claim_claimed_at)
    VALUES (?,?,'launched-thread','proj_test','hash',?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, owner, threadId ? 'linked' : 'submitting', threadId, threadId ? observe : null,
      settledAt, level, guard, pr && JSON.stringify(pr), at, at, decisionId, decisionId ? at : null);
  return id;
}

function addApproval(db, threadId, expiresAt, pushState) {
  const approvalId = randomUUID();
  const decisionId = recordDecision(db, { epoch: 0, assistantId, level: 'L3', action: 'approval',
    policy: 'test', outcome: 'pending', reason: 'Нужно одобрение', threadId, ticket: 'private-ticket-' + approvalId,
    claimTicket: 'private-claim-' + approvalId, metadata: { push: { state: pushState } } }, now);
  const payload = { kind: 'file_edit', title: 'Проверить план', plan: ['Посмотреть diff'], risk: 'Малый' };
  db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
    payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(
    approvalId, decisionId, assistantId, threadId, payload.kind, payload.title, JSON.stringify(payload), 'private-hash',
    randomUUID(), expiresAt, now);
  return approvalId;
}

function addRoutine(db, suffix, state, { enabled = true, binding = true } = {}) {
  const id = 'routine_' + suffix.toString(16).padStart(32, '0');
  db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,state,automation_id,desired_config_json,
    created_at,updated_at) VALUES (?,?,'ritual','proj_test',?,?,?,?,?)`)
    .run(id, assistantId, state, binding ? 'auto_' + suffix : null, JSON.stringify({ ...architectRitual, enabled, name: 'Routine ' + suffix }), now, now);
  return id;
}

function inbox(db, key, at, patch = {}) {
  return writeInboxItem(db, { key, assistantId, title: key, evidence: 'Карточка', source: 'assistant', kind: 'event', ...patch }, at).item;
}

test('todayGet joins pending approvals, urgent cards, active work, recent results, routine health and cached usage', async t => {
  const h = fixture(t);
  await flush();
  const { db } = h;
  db.prepare(`UPDATE assistant_profiles SET autonomy_level='L3',push_timezone='Europe/Moscow' WHERE id=?`).run(assistantId);
  db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,autonomy_level,
    autonomy_tripped_at,autonomy_tripped_reason) VALUES (?,'Second','','{}',0,'L2',?,'Ограничение')`).run(other, now - 1);
  db.exec('UPDATE assistant_global_state SET max_parallel=5, epoch=0 WHERE id=1');
  const launchDecision = recordDecision(db, { epoch: 0, assistantId, level: 'L3', action: 'launch', policy: 'admission',
    outcome: 'allowed', reason: 'Запуск', threadId: 'thr_approval', metadata: { title: 'Диагностика' } }, now - 2);
  const approvedWork = addLaunch(db, 'thr_approval', { level: 'L3', observe: 'waiting', decisionId: launchDecision });
  const approvalId = addApproval(db, 'thr_approval', now + 600, 'sent');
  addApproval(db, 'thr_expired', now, 'uncertain');
  const manual = addLaunch(db, 'thr_manual', { owner: other, observe: 'waiting' });
  const auto = addLaunch(db, 'thr_auto', { level: 'L2' });
  const uncertain = addLaunch(db, null, { owner: other });
  const pr = { number: 3, title: 'PR', state: 'open', url: 'https://github.com/sample/repo/pull/3',
    headRefName: 'work', checks: 'passing', review: 'approved', attention: 'ready_to_merge', updatedAt: 'ignored' };
  addLaunch(db, 'thr_recent', { level: 'L2', observe: 'reported', settledAt: now - day, guard: 'changed', pr, at: now - day });
  const result = (thread, key, at, outcome = 'done') => inbox(db, key, at, {
    kind: 'work_result', source: 'work', workThreadId: thread, workOutcome: outcome,
  });
  const older = result('thr_recent', 'same result', now - day, 'blocked');
  const recent = result('thr_recent', 'same result', now - 1);
  assert.equal(recent.id, older.id);
  const edge = result('thr_edge', 'edge', now - day);
  const old = result('thr_old', 'old', now - day - 1);
  db.prepare('UPDATE assistant_inbox_items SET updated_at=? WHERE id=?').run(now, old.id);
  result('thr_manual', 'still waiting', now - 1, 'needs_input');
  result('thr_approval', 'approval form', now - 1, 'needs_input');
  const open = inbox(db, 'open', now - 5, { importance: 'urgent' });
  const snoozed = inbox(db, 'snoozed', now - 4, { importance: 'urgent' });
  const due = inbox(db, 'due', now - 3, { importance: 'urgent' });
  const resolved = inbox(db, 'resolved', now - 2, { importance: 'urgent' });
  const snooze = db.prepare("UPDATE assistant_inbox_items SET status='snoozed',snoozed_until=? WHERE id=?");
  snooze.run(now + 1, snoozed.id);
  snooze.run(now, due.id);
  db.prepare("UPDATE assistant_inbox_items SET status='resolved' WHERE id=?").run(resolved.id);
  addRoutine(db, 1, 'ready');
  const paused = addRoutine(db, 2, 'ready', { enabled: false });
  const failing = addRoutine(db, 3, 'failed');
  const waiting = addRoutine(db, 4, 'waiting_root', { binding: false });
  const uncertainRoutine = addRoutine(db, 5, 'uncertain');
  db.prepare(`INSERT INTO assistant_pause_routines(epoch,routine_id,assistant_id,was_enabled,pause_result,created_at)
    VALUES (0,?,?,1,'paused',?)`).run(paused, assistantId, now);
  const quota = db.prepare(`INSERT INTO assistant_quota_snapshots(resource_id,plugin_id,provider_id,host_id,account_key,
    status,remaining_pct,resets_at,observed_at,raw_json,fetched_at) VALUES (?,'provider-test','codex',NULL,'private-account',
    'ok',51,?,?,'{}',?)`);
  quota.run('fresh', now + 6000, now - 3000, now);
  quota.run('stale', now + 6000, now - 1_000_000, now);

  await flush();
  const externalCalls = [h.threads.list, h.plugins.callRpc, h.plugins.experimental_discoverRpc];
  const before = externalCalls.map(fn => fn.mock.callCount());
  const snapshot = await h.rpc('todayGet');
  assert.equal(snapshot.asOf, now);
  assert.deepEqual(snapshot.team, [
    { assistantId: other, effectiveLevel: 'L1', tripped: true }, { assistantId, effectiveLevel: 'L3', tripped: false },
  ]);
  assert.equal(snapshot.upcomingRoutines.length, 5);
  assert.ok(snapshot.upcomingRoutines.every(row => row.nextRunAt === null && row.scheduleState === 'unknown'));
  assert.deepEqual(snapshot.approvals.map(row => [row.approvalId, row.assistantName, row.risk, row.canApprove, row.pushState]),
    [[approvalId, 'bb Watch', 'Малый', true, 'sent']]);
  assert.deepEqual(snapshot.urgent.items.map(row => row.itemId), [due.id, open.id]);
  assert.deepEqual(snapshot.urgent.trips, [{ assistantId: other, assistantName: 'Second', trippedAt: now - 1, reason: 'Ограничение' }]);
  assert.deepEqual(Object.fromEntries(snapshot.activeWork.map(row => [row.requestId, [row.level, row.status]])), {
    [approvedWork]: ['L3', 'waiting_approval'], [manual]: [null, 'waiting_input'], [auto]: ['L2', 'working'], [uncertain]: [null, 'uncertain'],
  });
  assert.deepEqual(snapshot.recentResults.map(row => row.itemId), [recent.id, edge.id]);
  assert.equal(snapshot.recentResults[0].guardState, 'changed');
  assert.equal(snapshot.recentResults[0].workOutcome, 'done');
  const { updatedAt, ...pullRequest } = pr;
  assert.deepEqual(snapshot.recentResults[0].pr, { outcome: 'available', pullRequest });
  assert.equal(snapshot.pause.unresumedCount, 1);
  assert.equal(snapshot.pause.activeAutonomousCount, 1);
  assert.equal(snapshot.pause.routines[0].name, 'Routine 2');
  assert.equal(snapshot.routinesHealth.healthyCount, 0);
  assert.deepEqual(Object.fromEntries(snapshot.routinesHealth.issues.map(row => [row.routineId, row.problem])), {
    [failing]: 'failed', [waiting]: 'waiting_root', [uncertainRoutine]: 'uncertain',
  });
  const { activeSlots, maxParallel, budgets, quotas } = snapshot.budgetAndQuotas;
  assert.equal(activeSlots, 2);
  assert.equal(maxParallel, 5);
  assert.deepEqual(budgets.find(row => row.assistantId === assistantId), { assistantId, assistantName: 'bb Watch',
    level: 'L3', dailyBudget: 3, usedToday: 1, timezone: 'Europe/Moscow', localDayStartMs: localDayStartMs(now, 'Europe/Moscow') });
  assert.ok(budgets.some(row => row.assistantId === other && row.level === 'L2' && row.usedToday === 0));
  assert.deepEqual(quotas.map(({ resourceId, status, remainingPct, ageMs }) => [resourceId, status, remainingPct, ageMs]),
    [['fresh', 'ok', 51, 3000], ['stale', 'unknown', null, 1_000_000]]);
  for (const secret of ['private-ticket', 'private-claim', 'private-hash', 'private-account'])
    assert.ok(!JSON.stringify(snapshot).includes(secret));
  assert.deepEqual(externalCalls.map(fn => fn.mock.callCount()), before);
});

test('next runs follow the verified automation and lose their time when a binding changes', async t => {
  const actual = { projectId: 'proj_test', enabled: true, origin: 'app', createdByThreadId: null,
    trigger: architectRitual.trigger, execution: { mode: 'script', script: 'true', timeoutMs: 1000, workingDirectory: { type: 'project' } },
    nextRunAt: now + 1000, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
    lastError: null, createdAt: 10, updatedAt: 10 };
  let at = now;
  const replies = { 'automations/automations_list': [
    { ...actual, id: 'auto_1', name: 'Scheduled' },
    { ...actual, id: 'auto_2', name: 'Disabled', enabled: false },
    { ...actual, id: 'auto_3', name: 'Awaiting scheduler', nextRunAt: null },
  ] };
  const h = fixture(t, { rpcReplies: replies, observerOptions: { now: () => at } });
  for (const [i, state] of ['ready', 'ready', 'ready', 'detached', 'deleted'].entries()) {
    addRoutine(h.db, i + 1, state, { binding: state === 'ready' });
  }
  await h.rpc('todayRefreshRoutines');
  const next = async () => (await h.rpc('todayGet')).upcomingRoutines.map(row => [row.name, row.scheduleState, row.nextRunAt]);
  assert.deepEqual(await next(), [['Scheduled', 'scheduled', now + 1000], ['Disabled', 'unscheduled', null],
    ['Awaiting scheduler', 'unknown', null]]);
  const previous = await h.rpc('todayGet');
  at += 5 * 60_000 + 1;
  const pending = Promise.withResolvers();
  const records = replies['automations/automations_list'];
  replies['automations/automations_list'] = () => pending.promise;
  const refresh = h.rpc('todayRefreshRoutines');
  const during = await h.rpc('todayGet');
  assert.equal(during.routinesHealth.checkedAt, now);
  assert.deepEqual(during.upcomingRoutines, previous.upcomingRoutines);
  pending.resolve(records.map(row => row.id === 'auto_1' ? { ...row, nextRunAt: at + 1000 } : row));
  assert.equal((await refresh).checkedAt, at);
  assert.deepEqual((await next())[0], ['Scheduled', 'scheduled', at + 1000]);
  h.db.exec("UPDATE assistant_routines SET revision=revision+1 WHERE automation_id='auto_1'");
  assert.deepEqual((await next())[0], ['Routine 1', 'unknown', null]);
});

test('todayGet and approvals remain available during a stalled quota refresh and routine health check', async t => {
  const h = await autonomyFixture(t, { level: 'L3' });
  const launched = await h.invokeTool(tools.launch, h.task);
  const work = h.rows.find(row => row.id === launched.threadId);
  const grant = h.launchRow(launched.decisionId);
  await h.invokeTool(tools.claim, { ticket: grant.claim_ticket }, work);
  const approvalId = addApproval(h.db, work.id, h.now() + 60_000, 'not_delivered');
  addRoutine(h.db, 1, 'ready');
  const providers = Promise.withResolvers(), routines = Promise.withResolvers();
  h.plugins.experimental_discoverRpc.mock.mockImplementation(() => providers.promise);
  h.rpcReplies['automations/automations_list'] = () => routines.promise;
  const quotaRefresh = h.rpc('quotaList', { refresh: true });
  const routineRefresh = h.rpc('todayRefreshRoutines');
  try {
    await flush();
    assert.equal(h.plugins.experimental_discoverRpc.mock.callCount(), 1);
    assert.ok(h.plugins.callRpc.mock.calls.some(call => call.arguments[0].method === 'automations_list'));
    let timer;
    try {
      const snapshot = await Promise.race([h.rpc('todayGet'), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Local snapshot waited for an external request')), 500);
      })]);
      assert.equal(snapshot.approvals[0].approvalId, approvalId);
      assert.equal(snapshot.approvals[0].canApprove, true);
    } finally { clearTimeout(timer); }
    const reply = await h.rpc('approvalDecide', { approvalId, choice: 'deny', expectedRevision: 0, requestId: randomUUID() });
    assert.equal(reply.status, 'denied');
    const audit = await h.rpc('decisionGet', { decisionId: launched.decisionId });
    assert.equal(audit.metadata.admission.dailyBudget, 3);
    assert.equal(audit.metadata.admission.quota, null);
    assert.ok(!JSON.stringify(audit).includes(grant.claim_ticket));
  } finally {
    providers.resolve([]);
    routines.resolve([{
      id: 'auto_1', projectId: 'proj_test', name: 'Externally paused', enabled: false, origin: 'app', createdByThreadId: null,
      nextRunAt: null, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null, lastError: null, createdAt: 10,
      updatedAt: 10, trigger: architectRitual.trigger, execution: { mode: 'agent', prompt: 'Check', providerId: 'codex',
        model: 'test-model', reasoningLevel: 'medium', permissionMode: 'accept-edits', environment: { type: 'project-default' },
        targetThreadId: h.root.id },
    }]);
    await Promise.all([quotaRefresh, routineRefresh]);
  }
  const snapshot = await h.rpc('todayGet');
  assert.equal(snapshot.approvals.length, 0);
  assert.deepEqual(snapshot.upcomingRoutines.map(row => [row.name, row.scheduleState, row.nextRunAt, row.problem]),
    [['Externally paused', 'unscheduled', null, 'uncertain']]);
  assert.deepEqual(snapshot.routinesHealth.issues.map(row => [row.name, row.problem]),
    [['Externally paused', 'uncertain']]);
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('today')));
});

test('attention deduplicates an approval form and its inbox result and keeps the tripwire warning after approval expires', async t => {
  const root = makeThread('thr_root');
  const h = fixture(t, { rows: [root] });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(root.id, assistantId);
  const approval = addApproval(h.db, 'thr_work', now + 10, 'sending');
  inbox(h.db, 'same form', now, { kind: 'work_result', source: 'work', workThreadId: 'thr_work', workOutcome: 'needs_input' });
  const summary = await h.rpc('attentionSummary');
  assert.deepEqual([summary.open, summary.pendingApprovals, summary.tripped, summary.total, summary.tone], [1, 1, 0, 1, 'critical']);
  assert.equal(attentionBadge(summary).count, 1);
  assert.match(attentionBadge(summary).label, /Одобрения L3: 1/);
  h.db.prepare('UPDATE assistant_approvals SET expires_at=? WHERE id=?').run(now, approval);
  h.db.prepare("UPDATE assistant_profiles SET autonomy_tripped_at=?,autonomy_tripped_reason='Растяжка' WHERE id=?").run(now, assistantId);
  h.threads.list.mock.mockImplementation(async () => { throw Error('BB unavailable'); });
  const next = await h.rpc('attentionSummary');
  assert.deepEqual([next.pendingApprovals, next.tripped, next.total, next.tone], [0, 1, 2, 'warning']);
  assert.equal(next.byAssistant[assistantId].tripped, 1);
});

test('archived Pals are excluded from todayGet and routine health refreshes', async t => {
  const h = fixture(t, { rpcReplies: { 'automations/automations_list': [] } });
  for (let i = 0; i < 5; i++) await flush();
  addRoutine(h.db, 1, 'ready');
  const automationLists = () => h.plugins.callRpc.mock.calls
    .filter(call => call.arguments[0].method === 'automations_list').length;
  await h.rpc('todayRefreshRoutines');
  assert.equal(automationLists(), 1);
  assert.equal((await h.rpc('todayGet')).upcomingRoutines.length, 1);

  h.db.prepare('UPDATE assistant_profiles SET archived_at=? WHERE id=?').run(now, assistantId);
  const archived = await h.rpc('todayGet');
  assert.deepEqual(archived.team, []);
  assert.deepEqual(archived.upcomingRoutines, []);
  const before = automationLists();
  const health = await h.rpc('todayRefreshRoutines');
  assert.equal(automationLists(), before);
  assert.deepEqual(health.issues, []);

  h.db.prepare('UPDATE assistant_profiles SET archived_at=NULL WHERE id=?').run(assistantId);
  await h.rpc('todayRefreshRoutines');
  assert.equal(automationLists(), before + 1);
  assert.equal((await h.rpc('todayGet')).upcomingRoutines.length, 1);
});

test('startup routine health warmup waits for the initial root scan', async t => {
  const root = makeThread('thr_startup_root');
  const metadata = new Map([[root.id, { assistantId }]]);
  const actual = { projectId: 'proj_test', enabled: true, origin: 'app', createdByThreadId: null,
    trigger: architectRitual.trigger, execution: { mode: 'script', script: 'true', timeoutMs: 1000, workingDirectory: { type: 'project' } },
    id: 'auto_1', name: 'Scheduled', nextRunAt: now + 1000, lastRunAt: null, runCount: 0, lastRunStatus: null,
    lastRunThreadId: null, lastError: null, createdAt: 10, updatedAt: 10 };
  const h = fixture(t, { rows: [root], metadata, rpcReplies: { 'automations/automations_list': [actual] } });
  await h.call('list');
  addRoutine(h.db, 1, 'ready');
  const automationLists = () => h.plugins.callRpc.mock.calls
    .filter(call => call.arguments[0].method === 'automations_list').length;
  for (let i = 0; i < 5; i++) await flush();
  const baseline = automationLists();
  assert.equal(h.db.prepare('SELECT archived_at FROM assistant_profiles WHERE id=?').get(assistantId).archived_at, null);

  const scanGate = Promise.withResolvers();
  h.threads.experimental_listPluginMetadata.mock.mockImplementation(async ({ threadIds }) => {
    await scanGate.promise;
    return { threads: threadIds.filter(id => metadata.has(id)).map(threadId => ({ threadId, metadata: metadata.get(threadId) })) };
  });
  h.reload();
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(automationLists(), baseline);

  scanGate.resolve();
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(automationLists(), baseline + 1);
  assert.deepEqual((await h.rpc('todayGet')).upcomingRoutines.map(row => [row.name, row.scheduleState, row.nextRunAt]),
    [['Scheduled', 'scheduled', now + 1000]]);
});

test('archiving working threads removes them from active work on the local dashboard', async t => {
  const h = await autonomyFixture(t);
  const launched = await h.invokeTool(tools.launch, h.task);
  const thread = h.rows.find(row => row.id === launched.threadId);
  thread.status = 'active';
  await h.emit('thread.active', { thread });
  assert.equal((await h.rpc('todayGet')).activeWork[0].threadId, thread.id);
  thread.archivedAt = h.now();
  await h.emit('thread.archived', { thread });
  const archived = await h.rpc('todayGet');
  assert.deepEqual(archived.activeWork, []);
  assert.equal(archived.pause.activeAutonomousCount, 0);
  thread.archivedAt = null;
  await h.emit('thread.unarchived', { thread });
  assert.equal((await h.rpc('todayGet')).activeWork[0].threadId, thread.id);
});

test('pending routine operations resolve through the routine_pending_op partial index', async t => {
  const h = fixture(t);
  const routineId = addRoutine(h.db, 9, 'ready');
  h.db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,result_json,created_at,updated_at)
    VALUES ('op_done',?,'tick','hash','{}','done','{}',?,?)`).run(routineId, now - day, now - day);
  // The partial index only helps queries whose predicate is covered by
  // `state IN ('pending','uncertain')`; keep every call site in that shape.
  const correlated = `o.routine_id=r.id AND o.state IN ('pending','uncertain') AND o.state='uncertain'`;
  const queries = [
    ['today', `SELECT r.id FROM assistant_routines r
      WHERE EXISTS(SELECT 1 FROM assistant_routine_ops o WHERE ${correlated})`, []],
    ['routineBadges', `SELECT r.id, EXISTS(SELECT 1 FROM assistant_routine_ops o WHERE ${correlated}) AS uncertain
      FROM assistant_routines r WHERE r.state NOT IN ('detached','deleted')`, []],
    ['unfinished', `SELECT * FROM assistant_routine_ops WHERE routine_id=? AND state IN ('pending','uncertain')`, [routineId]],
    ['hasPendingForAssistant', `SELECT 1 FROM assistant_routine_ops o JOIN assistant_routines r ON r.id=o.routine_id
      WHERE r.assistant_id=? AND o.state IN ('pending','uncertain') LIMIT 1`, [assistantId]],
    ['busyRoutine', `SELECT 1 FROM assistant_routine_ops WHERE routine_id=? AND state IN ('pending','uncertain')`, [routineId]],
  ];
  for (const [name, sql, args] of queries) {
    const plan = h.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
    assert.ok(plan.some(row => row.detail.startsWith('SEARCH') && row.detail.includes('routine_pending_op')),
      `${name} must SEARCH routine_pending_op: ${JSON.stringify(plan)}`);
    assert.ok(!plan.some(row => /^SCAN\s+(o|assistant_routine_ops)\b/.test(row.detail)),
      `${name} must not SCAN assistant_routine_ops: ${JSON.stringify(plan)}`);
  }
});

test('efficiencyGet counts exact 7-day cutoff buckets and top Pals from existing tables', async t => {
  const h = fixture(t);
  const { db } = h;
  const since = now - 7 * day;
  const decision = (outcome, at, action = 'launch', policy = 'admission') => recordDecision(db, {
    epoch: 0, assistantId, level: 'L2', action, policy, outcome, reason: 'test', metadata: {},
  }, at);
  decision('allowed', since);
  decision('deferred', since + 1);
  decision('rejected', now);
  decision('allowed', since - 1);
  decision('allowed', since, 'egress', 'egress_scope');
  decision('rejected', since + 2, 'egress', 'egress_loop');
  decision('rejected', since - 1, 'egress', 'egress_loop');

  const work = (key, at, outcome) => writeInboxItem(db, {
    key, assistantId, title: key, evidence: 'result', source: 'work', kind: 'work_result',
    workThreadId: 'thr_' + key, workOutcome: outcome,
  }, at).item;
  work('done-edge', since, 'done');
  work('blocked', since + 1, 'blocked');
  work('failed', now, 'failed');
  work('settled', now, 'settled');
  work('old', since - 1, 'done');
  writeInboxItem(db, { key: 'watch-edge', assistantId, title: 'watch', evidence: 'watch', source: 'watch', kind: 'event' }, since);
  writeInboxItem(db, { key: 'watch-old', assistantId, title: 'watch old', evidence: 'watch', source: 'watch', kind: 'event' }, since - 1);

  const approval = (status, at) => {
    const approvalId = randomUUID();
    const decisionId = recordDecision(db, { epoch: 0, assistantId, level: 'L3', action: 'approval', policy: 'test',
      outcome: 'pending', reason: 'test', threadId: 'thr_approval_' + status, metadata: {} }, at);
    db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
      payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      approvalId, decisionId, assistantId, 'thr_approval_' + status, 'file_edit', 'title', '{"kind":"file_edit","title":"title","plan":["x"],"risk":"x"}',
      'hash-' + approvalId, randomUUID(), status, at + 100, at);
  };
  approval('approved', since);
  approval('denied', now);
  approval('expired', now);
  approval('approved', since - 1);

  const summary = await h.rpc('efficiencyGet', {});
  assert.equal(summary.windowDays, 7);
  assert.equal(summary.until, now);
  assert.equal(summary.since, since);
  assert.deepEqual(summary.launches, { allowed: 1, deferred: 1, rejected: 1 });
  assert.deepEqual(summary.workOutcomes, { done: 1, blocked: 1, failed: 1, settled: 1 });
  assert.deepEqual(summary.approvals, { approved: 1, denied: 1, expired: 1 });
  assert.deepEqual(summary.egress, { allowed: 1, rejected: 1, loops: 1 });
  assert.equal(summary.watchEvents, 1);
  assert.deepEqual(summary.topPals, [{ assistantId, assistantName: profileInput.name, launches: 1, workDone: 1, approvals: 1 }]);
  const thirty = await h.rpc('efficiencyGet', { days: 30 });
  assert.equal(thirty.windowDays, 30);
  const legacy = await h.rpc('efficiencyGet', {});
  assert.deepEqual(Object.keys(legacy).sort(), ['approvals', 'egress', 'launches', 'since', 'topPals', 'until', 'watchEvents', 'windowDays', 'workOutcomes']);
  assert.deepEqual(Object.keys(legacy.workOutcomes).sort(), ['blocked', 'done', 'failed', 'settled']);
  const detail = await h.rpc('efficiencyGet', { detail: true });
  assert.equal(typeof detail.retentionDays, 'number');
  assert.equal(typeof detail.windowTruncated, 'boolean');
  assert.deepEqual(Object.keys(detail.approvalOutcomes).sort(), ['awaiting', 'executed', 'failed', 'uncertain']);
  assert.equal(detail.workOutcomes.needs_input, 0);
  assert.equal(detail.workOutcomes.needs_decision, 0);
});

test('efficiencyGet detail keeps failed and uncertain approvals out of executed outcomes', async t => {
  const h = fixture(t);
  const approval = (status, index) => {
    const approvalId = randomUUID();
    const decisionId = recordDecision(h.db, { epoch: 0, assistantId, level: 'L3', action: 'approval', policy: 'test',
      outcome: 'pending', reason: 'test', threadId: 'thr_detail_' + status + index, metadata: {} }, now - 100);
    h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
      payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      approvalId, decisionId, assistantId, 'thr_detail_' + status + index, 'file_edit', 'title', '{"kind":"file_edit","title":"title","plan":["x"],"risk":"x"}',
      'hash-' + approvalId, randomUUID(), status, now + 100, now - 100);
  };
  approval('executed', 0);
  approval('failed', 1);
  approval('uncertain', 2);
  approval('approved', 3);
  const legacy = await h.rpc('efficiencyGet', {});
  assert.equal(legacy.approvals.approved, 4);
  assert.equal('approvalOutcomes' in legacy, false);
  const detail = await h.rpc('efficiencyGet', { detail: true });
  assert.deepEqual(detail.approvalOutcomes, { executed: 1, failed: 1, uncertain: 1, awaiting: 1 });
  h.db.prepare('UPDATE assistant_global_state SET decision_retention_days=7 WHERE id=1').run();
  const truncated = await h.rpc('efficiencyGet', { days: 30, detail: true });
  assert.equal(truncated.retentionDays, 7);
  assert.equal(truncated.windowTruncated, true);
});

test('efficiencyGet counts the full approval execution lifecycle and ranks top Pals deterministically', async t => {
  const h = fixture(t);
  const since = now - 7 * day;
  const approval = (status, index) => {
    const approvalId = randomUUID();
    const decisionId = recordDecision(h.db, { epoch: 0, assistantId, level: 'L3', action: 'approval', policy: 'test',
      outcome: 'pending', reason: 'test', threadId: 'thr_lifecycle_' + status + index, metadata: {} }, now - 100);
    h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
      payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      approvalId, decisionId, assistantId, 'thr_lifecycle_' + status + index, 'file_edit', 'title', '{"kind":"file_edit","title":"title","plan":["x"],"risk":"x"}',
      'hash-' + approvalId, randomUUID(), status, now + 100, now - 100);
  };
  ['approved', 'executing', 'executed', 'failed', 'uncertain'].forEach((status, index) => approval(status, index));
  let summary = await h.rpc('efficiencyGet', {});
  assert.equal(summary.approvals.approved, 5);

  const ids = [];
  const { id: profileFixtureId, ...profileSeed } = profileInput;
  for (let i = 0; i < 5; i++) {
    const response = await h.call('save', { ...profileSeed, id: 'asst_' + randomUUID(), name: 'Rank ' + i });
    assert.match(response.id, /^asst_/);
    ids.push(response.id);
  }
  for (const [index, id] of [assistantId, ...ids].entries()) {
    for (let n = 0; n <= index % 2; n++) recordDecision(h.db, {
      epoch: 0, assistantId: id, level: 'L2', action: 'launch', policy: 'admission', outcome: 'allowed', reason: 'test', metadata: {},
    }, since + index + n);
  }
  summary = await h.rpc('efficiencyGet', {});
  assert.ok(summary.topPals.length <= 5);
  const rank = row => row.launches + row.workDone + row.approvals;
  assert.deepEqual([...summary.topPals].sort((a, b) => rank(b) - rank(a) || b.launches - a.launches || b.workDone - a.workDone ||
    b.approvals - a.approvals || a.assistantName.localeCompare(b.assistantName) || a.assistantId.localeCompare(b.assistantId)), summary.topPals);
  assert.ok(summary.topPals.every(row => row.launches > 0));
});
