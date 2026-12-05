import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flush, workFixture } from './server-fixture.mjs';

async function fixture(t, options) {
  t.mock.timers.enable({ apis: ['Date','setTimeout','setInterval'], now: 1000000 });
  const h = await workFixture(t, options);
  const signal = (name, patch = {}) => h.emit(name, { thread: h.thread, ...patch });
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  const detail = () => h.rpc('workResultGet', { itemId: h.launch().result_item_id });
  return { ...h, signal, tick, detail };
}

test('unknown threads are filtered before reads, duplicate idle preserves deadline, active cancels it', async t => {
  const h = await fixture(t);
  const before = h.threads.list.mock.callCount();
  await h.emit('thread.idle', { thread: { id: 'unknown' } });
  assert.equal(h.threads.list.mock.callCount(), before);
  h.thread.status = 'idle';
  await h.signal('thread.idle');
  const due = h.launch().idle_due_at;
  await h.tick(1000);
  await h.signal('thread.idle');
  assert.equal(h.launch().idle_due_at, due);
  h.thread.status = 'active';
  await Promise.all([h.signal('thread.active'), h.signal('thread.idle')]);
  assert.equal(h.launch().observe_state, 'working');
  await h.tick(21000);
  assert.equal(h.launch().result_item_id, null);
  assert.equal(h.launch().idle_due_at, null);
});

test('active invalidates an idle deadline while the output read is in flight', async t => {
  const h = await fixture(t);
  const output = Promise.withResolvers();
  h.threads.output.mock.mockImplementation(() => output.promise);
  h.thread.status = 'idle';
  await h.signal('thread.idle');
  await h.tick(20000);
  assert.equal(h.threads.output.mock.callCount(), 1);
  h.thread.status = 'active';
  const active = h.events.get('thread.active')({ thread: h.thread });
  output.resolve({ output: 'superseded' });
  await active;
  assert.equal(h.launch().observe_state, 'working');
  assert.equal(h.launch().result_item_id, null);
});

test('pending interactions override idle and need confirmation after 45 seconds', async t => {
  const h = await fixture(t);
  Object.assign(h.thread, { status: 'idle', hasPendingInteraction: true });
  let pending = [];
  h.threads.interactions.list.mock.mockImplementation(async () => pending);
  await h.signal('thread.idle');
  assert.equal(h.launch().observe_state, 'waiting');
  await h.tick(45000);
  assert.equal(h.launch().observe_state, 'working');
  pending = [{ status: 'pending', payload: { title: 'Вопрос' } }];
  await h.signal('interaction.pending', { interaction: pending[0] });
  await h.tick(44999);
  assert.equal(h.launch().result_item_id, null);
  await h.tick(1);
  assert.equal((await h.detail()).item.workOutcome, 'needs_input');
  assert.match((await h.detail()).item.evidence, /Вопрос/);
});

test('background activity and queued work back off before taking an archived thread output', async t => {
  const h = await fixture(t);
  Object.assign(h.thread, { archivedAt: 1, status: 'idle', environmentId: 'env' });
  h.thread.activity.activeBackgroundAgentCount = 1;
  await h.signal('thread.idle');
  await h.tick(20000);
  assert.equal(h.launch().idle_due_at - Date.now(), 60000);
  h.thread.activity.activeBackgroundAgentCount = 0;
  h.thread.queuedWork = 'queued';
  await h.tick(60000);
  assert.equal(h.launch().idle_due_at - Date.now(), 120000);
  h.thread.queuedWork = 'none';
  h.threads.output.mock.mockImplementation(async () => ({ output: 'z'.repeat(1400) }));
  await h.tick(120000);
  assert.equal(h.launch().observe_state, 'settled_idle');
  assert.equal(h.launch().environment_id, 'env');
  assert.equal((await h.detail()).lastOutput, 'z'.repeat(1200));
  assert.equal((await h.detail()).item.workOutcome, 'settled');
});

test('busy rechecks reach the thirty-minute ceiling before yielding to periodic reconciliation', async t => {
  const h = await fixture(t, { observerOptions: { RECONCILE_EVERY_MS: 86400000 } });
  h.thread.status = 'idle';
  h.thread.activity.activeWorkflowCount = 1;
  await h.signal('thread.idle');
  await h.tick(20000);
  for (const delay of [60000,120000,240000,480000,960000,1800000]) {
    assert.equal(h.launch().idle_due_at - Date.now(), delay);
    await h.tick(delay);
  }
  assert.equal(h.launch().observe_state, 'working');
  assert.equal(h.launch().idle_due_at, null);
  assert.equal(h.launch().result_item_id, null);
});

test('CAS after delayed output protects a committed report and subsequent unreported follow-up', async t => {
  const h = await fixture(t);
  let finish;
  h.threads.output.mock.mockImplementation(async () => new Promise(resolve => { finish = resolve; }));
  h.thread.status = 'idle';
  await h.signal('thread.idle');
  await h.tick(20000);
  const { itemId } = await h.report({ status: 'done', summary: 'Structured' });
  finish({ output: 'stale' });
  await flush();
  await h.signal('thread.idle');
  h.thread.status = 'active';
  await h.signal('thread.active');
  h.thread.status = 'idle';
  await h.signal('thread.idle');
  await h.tick(20000);
  const detail = await h.detail();
  assert.equal(detail.item.id, itemId);
  assert.equal(detail.item.revision, 0);
  assert.equal(detail.item.evidence, 'Structured');
  assert.equal(detail.launch.observeState, 'reported');
  assert.equal(detail.launch.settledAt, Date.now());
  assert.equal(h.threads.output.mock.callCount(), 1);
});

for (const outcome of ['retry','decline','503','mismatch']) {
  test('thread.failed + turn.failed share one grace period: ' + outcome, async t => {
    const replies = {}, h = await fixture(t, { rpcReplies: replies });
    h.thread.status = 'error';
    let calls = 0;
    replies['provider-retry/decision.get'] = () => {
      calls++;
      if (outcome === '503') throw { status: 503 };
      return { requestId: outcome === 'mismatch' ? 'old' : 'req', decision: outcome === 'decline' ? { kind: 'decline' }
        : { kind: 'retry', sendAt: Date.now() + 10000 } };
    };
    await h.signal('thread.failed', { error: 'Bad\u202e' + 'x'.repeat(600) });
    await h.tick(1000);
    await h.emit('turn.failed', { threadId: h.thread.id, requestId: 'req', errorInfo: { category: 'internal' } });
    await h.tick(13999);
    assert.equal(calls, 0);
    await h.tick(1);
    assert.equal(calls, 1);
    if (outcome === 'retry') {
      assert.equal(h.launch().observe_state, 'waiting');
      assert.equal(h.launch().idle_due_at, Date.now() + 70000);
      assert.equal(h.launch().result_item_id, null);
      h.thread.status = 'active';
      await h.tick(70000);
      assert.equal(h.launch().observe_state, 'working');
    } else {
      assert.equal((await h.detail()).item.workOutcome, 'failed');
      assert.equal(h.launch().failure_text.length, 500);
      assert.ok(!h.launch().failure_text.includes('\u202e'));
    }
  });
}

test('reload reconciles idle, restored deadline, error and missing thread; unavailable reads are retried', async t => {
  const h = await fixture(t);
  const error = await h.start(), gone = await h.start(), due = await h.start(), unavailable = await h.start();
  h.thread.status = due.status = 'idle';
  error.status = 'error';
  h.rows.splice(h.rows.indexOf(gone), 1);
  const original = h.threads.list;
  const intercepted = t.mock.method(h.threads, 'list', args => {
    if (args.threadIds?.includes(unavailable.id) && args.threadIds.length === 1) throw Error('offline');
    return original(args);
  });
  h.db.prepare('UPDATE assistant_work_launches SET idle_due_at=? WHERE thread_id=?').run(Date.now() + 3000, due.id);
  h.reload();
  await flush();
  const state = row => h.db.prepare('SELECT * FROM assistant_work_launches WHERE thread_id=?').get(row.id);
  assert.equal(state(gone).observe_state, 'gone');
  assert.equal(state(unavailable).observe_state, 'linked');
  assert.equal(state(h.thread).idle_due_at - Date.now(), 5000);
  await h.tick(3000);
  assert.equal(state(due).observe_state, 'settled_idle');
  await h.tick(2000);
  assert.equal(h.launch().observe_state, 'settled_idle');
  await h.tick(10000);
  assert.equal(state(error).observe_state, 'failed');
  intercepted.mock.restore();
  await h.tick(600000);
  assert.equal(state(unavailable).observe_state, 'working');
});

test('dispose cancels armed deadlines and ignores callbacks retained by the host', async t => {
  const h = await fixture(t);
  h.thread.status = 'idle';
  await h.signal('thread.idle');
  const callback = h.events.get('thread.deleted');
  const previous = h.launch();
  h.dispose();
  await callback({ thread: h.thread });
  await h.tick(600001);
  assert.deepEqual(h.launch(), previous);
  assert.equal(h.threads.output.mock.callCount(), 0);
});

test('thread failure diagnostics redact leaked secrets before clipping and on every read path', async t => {
  const h = await fixture(t);
  h.thread.status = 'error';
  const token = 'ghp_abcdefghij0123456789abcd';
  // Push the token past the 500-char clip boundary edge: redaction must run before clipping.
  await h.signal('thread.failed', { error: 'x'.repeat(480) + ' ' + token + ' sk-abcdef123456' });
  await h.tick(15000);
  const detail = await h.detail();
  assert.equal(detail.item.workOutcome, 'failed');
  assert.equal(detail.item.evidence.includes(token), false);
  assert.equal(detail.item.evidence.includes('sk-abcdef123456'), false);
  assert.match(detail.item.evidence, /\[redacted\]/);
  assert.equal(h.launch().failure_text.includes('ghp_'), false);
  assert.equal(h.launch().failure_text.includes('sk-'), false);
  assert.match(detail.launch.failureText, /\[redacted\]/);
});

test('pending interaction prompts redact leaked secrets before clipping into the needs_input card', async t => {
  const h = await fixture(t);
  Object.assign(h.thread, { status: 'idle', hasPendingInteraction: true });
  h.threads.interactions.list.mock.mockImplementation(async () => [
    { status: 'pending', payload: { title: 'Подтвердите токен ghp_abcdefghij0123456789abcd' } }]);
  await h.signal('thread.idle');
  await h.tick(45000);
  const detail = await h.detail();
  assert.equal(detail.item.workOutcome, 'needs_input');
  assert.equal(detail.item.evidence.includes('ghp_'), false);
  assert.match(detail.item.evidence, /\[redacted\]/);
});

test('periodic observer skips settled work until active and coalesces overlapping reconciliations', async t => {
  const h = await fixture(t);
  const history = await h.start();
  h.db.prepare("UPDATE assistant_work_launches SET settled_at=?,observe_state='settled_idle' WHERE thread_id=?")
    .run(Date.now(), history.id);
  const reads = h.threads.list;
  const blocked = Promise.withResolvers();
  const observed = [];
  let hold = true;
  t.mock.method(h.threads, 'list', async args => {
    if (args.threadIds) observed.push(...args.threadIds);
    if (hold && args.threadIds?.includes(h.thread.id)) await blocked.promise;
    return reads(args);
  });
  await h.tick(10 * 60_000);
  await h.tick(10 * 60_000);
  assert.deepEqual(observed, [h.thread.id]);
  hold = false;
  blocked.resolve();
  await flush();
  assert.deepEqual(observed, [h.thread.id]);
  history.status = 'active';
  await h.emit('thread.active', { thread: history });
  const row = h.db.prepare('SELECT observe_state,settled_at FROM assistant_work_launches WHERE thread_id=?').get(history.id);
  assert.deepEqual({ ...row }, { observe_state: 'working', settled_at: null });
  observed.length = 0;
  await h.tick(10 * 60_000);
  assert.deepEqual(observed.sort(), [h.thread.id, history.id].sort());
});
