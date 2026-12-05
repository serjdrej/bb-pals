import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { recordDecision } from '../decision-log.ts';
import { fingerprint } from '../routine-service.ts';
import { autonomyToolNames as tools } from '../work-roles.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { autonomyFixture, flush } from './server-fixture.mjs';

const watchPilotTarget = { projectId: 'proj_example', automationId: 'auto_example' };

function seedRoutines(h) {
  const records = new Map();
  const changes = [];
  const projectId = h.root.projectId;
  function add(id, project, enabled = true) {
    const a = { id, projectId: project, name: id, enabled,
      origin: 'app', createdByThreadId: null, nextRunAt: null, lastRunAt: null, runCount: 0,
      lastRunStatus: null, lastRunThreadId: null, lastError: null, createdAt: 10, updatedAt: 10,
      trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
      execution: { mode: 'agent', prompt: 'Прочитать сводку', providerId: 'codex', model: 'test-model',
        reasoningLevel: 'medium', permissionMode: 'accept-edits', environment: { type: 'project-default' },
        targetThreadId: h.root.id } };
    records.set(id, a);
    return a;
  }
  h.db.prepare('UPDATE assistant_profiles SET watch_project_id=?,watch_automation_id=? WHERE id=?')
    .run(watchPilotTarget.projectId, watchPilotTarget.automationId, assistantId);
  const pilot = add(watchPilotTarget.automationId, watchPilotTarget.projectId);
  const candidates = ['ready', 'broken', 'missing', 'disabled', 'external', 'resumeFailure'];
  const ids = Object.fromEntries(candidates.map((name, index) => [name, 'routine_' + String(index).padStart(32, '0')]));
  ids.pilot = 'pilot:' + assistantId;
  for (const name of candidates) {
    const a = name === 'missing' ? null : add('auto_' + name, projectId, name !== 'disabled');
    h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,project_id,kind,state,revision,automation_id,external_fingerprint,
      created_at,updated_at) VALUES (?,?,?,'ritual','ready',1,?,?,10,10)`)
      .run(ids[name], assistantId, projectId, 'auto_' + name, a ? fingerprint(a) : null);
  }
  const read = ({ input: { automationId } }) => {
    const a = records.get(automationId);
    if (!a) throw Object.assign(Error('missing'), { status: 404 });
    return a;
  };
  function toggle(enabled) {
    return args => {
      const a = read(args);
      changes.push({ id: a.id, enabled });
      if (a.id === 'auto_broken' || (enabled && a.id === 'auto_resumeFailure')) throw Error('automations error');
      a.enabled = enabled;
      a.updatedAt++;
      return a;
    };
  }
  Object.assign(h.rpcReplies, {
    'automations/automations_get': read,
    'automations/automations_list': ({ input }) => [...records.values()].filter(a => a.projectId === input.projectId),
    'automations/automations_pause': toggle(false),
    'automations/automations_resume': toggle(true),
  });
  return { records, changes, ids, pilot };
}

test('pause commits the epoch, cancels approvals and their forms, and stops only active autonomous work', async t => {
  const h = await autonomyFixture(t, { level: 'L3', maxParallel: 4 });
  const { ids, changes, pilot } = seedRoutines(h);
  const manual = await h.rpc('workStart', { assistantId, requestId: randomUUID(), request: composerRequest });
  const opened = await h.invokeTool(tools.launch, { ...h.task, key: 'approval' });
  const active = h.rows.find(row => row.id === opened.threadId);
  await h.invokeTool(tools.claim, { ticket: h.launchRow(opened.decisionId).claim_ticket }, active);
  const unclaimed = await h.invokeTool(tools.launch, { ...h.task, key: 'unclaimed' });
  const idle = await h.invokeTool(tools.launch, { ...h.task, key: 'idling' });
  h.rows.find(row => row.id === idle.threadId).status = 'idle';
  h.threads.stop = t.mock.fn(async ({ threadId }) => {
    assert.equal(h.db.prepare('SELECT paused FROM assistant_global_state').get().paused, 1);
    if (threadId === unclaimed.threadId) throw Error('stop failed');
    h.rows.find(row => row.id === threadId).status = 'idle';
    return { ok: true };
  });
  let form;
  h.bb.ui.requestInput.mock.mockImplementation((input, { signal }) => new Promise(resolve => {
    form = { input, signal };
    signal.addEventListener('abort', () => resolve({ outcome: 'cancelled', reason: 'request-aborted' }), { once: true });
  }));
  const work = h.invokeTool(tools.approval, { kind: 'file_edit', title: 'Правка', plan: ['Изменить файл'], risk: 'Локальная' }, active);
  for (let i = 0; !form && i < 30; i++) await flush();
  assert.ok(form);
  const ticket = randomUUID(), claim = randomUUID();
  const pending = recordDecision(h.db, { epoch: 0, action: 'launch', policy: 'admission', outcome: 'pending',
    reason: '', ticket, claimTicket: claim }, h.now());
  const deferred = recordDecision(h.db, { epoch: 0, action: 'launch', policy: 'parallel_limit', outcome: 'deferred',
    reason: '', metadata: h.task }, h.now());

  assert.equal((await h.rpc('pauseGet', {})).activeAutonomousCount, 2);
  const reads = h.threads.list.mock.calls.map(({ arguments: [args] }) => args)
    .filter(args => args.threadIds?.includes(active.id) && args.originPluginId);
  assert.equal(reads.at(-1).limit, 200);
  const input = { paused: true, expectedRevision: 0, stopRunning: true, requestId: randomUUID() };
  assert.equal((await h.call('pauseSet', input, { kind: 'plugin', pluginId: 'foreign' })).code, 'FORBIDDEN');
  const [result, replay] = await Promise.all([h.rpc('pauseSet', input), h.rpc('pauseSet', input)]);
  assert.deepEqual(result, replay);
  assert.deepEqual(await h.rpc('pauseSet', input), result);
  assert.deepEqual([result.paused, result.epoch, result.revision, result.pausedAt, result.stoppedCount], [true, 1, 1, h.now(), 1]);
  assert.deepEqual(result.stopFailures, [{ threadId: unclaimed.threadId, code: 'failed' }]);
  assert.deepEqual(h.threads.stop.mock.calls.map(call => call.arguments[0].threadId).sort(), [active.id, unclaimed.threadId].sort());
  assert.equal(h.rows.find(row => row.id === manual.threadId).status, 'active');
  assert.equal(h.root.status, 'active');
  assert.equal(form.signal.aborted, true);
  assert.equal((await work).status, 'cancelled');
  const approval = await h.rpc('approvalGet', { approvalId: form.input.payload.approvalId });
  assert.equal(approval.status, 'cancelled');
  assert.equal(approval.revision, 1);
  for (const id of [pending, deferred, approval.decisionId])
    assert.equal((await h.rpc('decisionGet', { decisionId: id })).outcome, 'stopped');
  assert.equal(h.launchRow(unclaimed.decisionId).claim_ticket, null);
  assert.equal(h.db.prepare('SELECT ticket FROM assistant_decisions WHERE id=?').get(pending).ticket, null);
  const snapshot = new Map(result.routines.map(routine => [routine.routineId, routine]));
  assert.equal(snapshot.get(ids.pilot).pauseResult, 'paused');
  assert.equal(pilot.enabled, false);
  assert.deepEqual([snapshot.get(ids.broken).pauseResult, snapshot.get(ids.broken).wasEnabled], ['failed', true]);
  assert.equal(snapshot.get(ids.missing).pauseResult, 'missing');
  assert.equal(snapshot.get(ids.disabled).pauseResult, 'already_paused');
  assert.equal(changes.filter(change => change.id === pilot.id).length, 1);
  assert.equal((await h.dispatchHooks.get('message.dispatch')({ thread: h.root, attempt: 'start-turn', initiator: 'user' })).action, 'proceed');

  const off = await h.rpc('pauseSet', { paused: false, expectedRevision: 1, requestId: randomUUID() });
  assert.deepEqual([off.paused, off.epoch, off.revision, off.pausedAt], [false, 1, 2, h.now()]);
  await h.tick();
  assert.equal((await h.rpc('decisionGet', { decisionId: deferred })).outcome, 'stopped');
  assert.equal(pilot.enabled, false);
  assert.deepEqual((await h.rpc('decisionList', { action: 'resume' })).items.map(row => row.outcome), ['allowed']);
  assert.equal((await h.call('pauseSet', { ...input, paused: false })).code, 'CONFLICT');
  assert.equal((await h.call('pauseSet', { ...input, requestId: randomUUID() })).currentRevision, 2);
});

test('resume is explicit, scoped to the current epoch, and reports external changes and partial failure', async t => {
  const h = await autonomyFixture(t);
  const { ids, records, changes, pilot } = seedRoutines(h);
  await h.rpc('pauseSet', { paused: true, expectedRevision: 0, requestId: randomUUID() });
  const input = { epoch: 1, routineIds: [ids.pilot, ids.external, ids.disabled, 'unknown', ids.resumeFailure, ids.ready],
    requestId: randomUUID() };
  assert.equal((await h.call('pauseResumeRoutines', input)).code, 'CONFLICT');
  await h.rpc('pauseSet', { paused: false, expectedRevision: 1, requestId: randomUUID() });
  assert.equal((await h.call('pauseResumeRoutines', { ...input, epoch: 2 })).code, 'CONFLICT');
  records.get('auto_external').execution.prompt = 'Изменено в Automations';
  const result = await h.rpc('pauseResumeRoutines', input);
  assert.deepEqual(result.items.map(item => item.status), ['resumed', 'changed', 'ineligible', 'missing', 'failed', 'resumed']);
  assert.equal(records.get('auto_external').enabled, false);
  assert.equal(pilot.enabled, true);
  assert.equal((await h.rpc('pauseGet', {})).routines.find(row => row.routineId === ids.pilot).resumedAt, h.now());
  const newRequest = await h.rpc('pauseResumeRoutines', { ...input, routineIds: [ids.pilot], requestId: randomUUID() });
  assert.equal(newRequest.items[0].status, 'already_resumed');
  await h.reload();
  assert.deepEqual(await h.rpc('pauseResumeRoutines', input), result);
  assert.equal(changes.filter(change => change.id === pilot.id && change.enabled).length, 1);
});

test('resume refuses an archived root even when its paused automation matches the snapshot', async t => {
  const h = await autonomyFixture(t);
  const { ids, pilot } = seedRoutines(h);
  await h.rpc('pauseSet', { paused: true, expectedRevision: 0, requestId: randomUUID() });
  await h.rpc('pauseSet', { paused: false, expectedRevision: 1, requestId: randomUUID() });
  h.root.archivedAt = h.now();
  const { items } = await h.rpc('pauseResumeRoutines', { epoch: 1, requestId: randomUUID(), routineIds: [ids.pilot] });
  assert.equal(items[0].status, 'archived');
  assert.equal(pilot.enabled, false);
});

test('retry stops only failed routines in the same epoch and recovers a lost pause ACK', async t => {
  const h = await autonomyFixture(t);
  const { ids, records, changes } = seedRoutines(h);
  const pause = h.rpcReplies['automations/automations_pause'];
  h.rpcReplies['automations/automations_pause'] = args => {
    if (args.input.automationId === 'auto_broken') {
      records.get('auto_broken').enabled = false;
      throw Error('lost pause ACK');
    }
    return pause(args);
  };
  const first = await h.rpc('pauseSet', { paused: true, expectedRevision: 0, requestId: randomUUID() });
  assert.equal(first.routines.find(row => row.routineId === ids.broken).pauseResult, 'failed');
  const count = changes.length;
  const retry = { paused: true, expectedRevision: 1, requestId: randomUUID(), stopRunning: false };
  assert.deepEqual(JSON.parse(JSON.stringify(retry)), retry);
  const done = await h.rpc('pauseSet', retry);
  assert.deepEqual(JSON.parse(JSON.stringify(done)), done);
  assert.deepEqual([done.epoch, done.revision, done.pausedAt], [first.epoch, first.revision, first.pausedAt]);
  assert.deepEqual(await h.rpc('pauseSet', retry), done);
  assert.equal(changes.length, count);
  const recovered = done.routines.find(row => row.routineId === ids.broken);
  assert.deepEqual([recovered.pauseResult, recovered.wasEnabled], ['paused', true]);
  assert.deepEqual(done.routines.filter(row => row.routineId !== ids.broken),
    first.routines.filter(row => row.routineId !== ids.broken));
});

test('closing an active profile operation automatically retries its failed pause snapshots', async t => {
  const h = await autonomyFixture(t);
  const { ids, changes } = seedRoutines(h);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  h.threads.update.mock.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return h.root;
  });
  const save = h.call('save', { ...profileInput, name: 'Новое имя' });
  try {
    await Promise.race([entered.promise, save.then(result => assert.fail(JSON.stringify(result)))]);
    const stopped = await h.rpc('pauseSet', { paused: true, expectedRevision: 0, requestId: randomUUID() });
    assert.equal(stopped.routines.find(row => row.routineId === ids.ready).pauseResult, 'failed');
    assert.equal(changes.length, 0);
  } finally {
    release.resolve();
    await save;
  }
  await flush();
  const resumed = await h.rpc('pauseGet', {});
  assert.deepEqual([resumed.epoch, resumed.revision, resumed.paused], [1, 1, true]);
  assert.equal(resumed.routines.find(row => row.routineId === ids.ready).pauseResult, 'paused');
  assert.equal(changes.filter(row => row.id === 'auto_ready').length, 1);
});
