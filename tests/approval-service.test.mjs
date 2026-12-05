import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { approvalFormPayload } from '../rpc.ts';
import { pruneDecisions } from '../decision-log.ts';
import { approvalFormSubmission } from '../ui-logic.ts';
import { autonomyToolNames as tools, rootToolNames, workToolNames } from '../work-roles.ts';
import { assistantId } from './fixtures.mjs';
import { autonomyFixture, flush, makeThread } from './server-fixture.mjs';

const day = 86_400_000;
const commit = { kind: 'git_commit', title: 'Сохранить исправление', plan: ['Создать один коммит'], risk: 'Локальный коммит',
  files: ['README.md'], diffExcerpt: '-old\n+new', rollback: 'Revert the commit' };
const sha = 'a123456789abcdef'.repeat(3).slice(0, 40);
const merge = { ...commit, kind: 'pr_merge', title: 'Слить PR', target: { repo: 'Acme/widgets', prNumber: 42, headSha: sha,
  ref: 'refs/heads/feature', mergeMethod: 'rebase' } };
const ready = { ...merge, kind: 'pr_ready', title: 'Перевести PR в Ready',
  target: { repo: merge.target.repo, prNumber: 42, headSha: sha, ref: 'feature' } };
const pull = { number: 42, url: 'https://github.com/acme/widgets/pull/42', state: 'OPEN', headRefOid: sha,
  headRefName: 'feature', isDraft: false, autoMergeRequest: null };

async function until(check) {
  for (let i = 0; i < 40; i++) {
    const value = await check();
    if (value) return value;
    await flush();
  }
  assert.fail('Expected asynchronous approval state');
}

async function fixture(t, options = {}) {
  const h = await autonomyFixture(t, { level: 'L3', ...options });
  const forms = [];
  h.bb.ui.requestInput.mock.mockImplementation((input, { signal }) => new Promise(resolve => {
    const payload = approvalFormPayload.parse(input.payload);
    const form = { input, signal, payload, ignoreAbort: false,
      submit(choice, note = '') { resolve({ outcome: 'submitted', value: approvalFormSubmission(payload, choice, note) }); },
      cancel(reason) { resolve({ outcome: 'cancelled', reason }); }, resolve };
    signal.addEventListener('abort', () => { if (!form.ignoreAbort) form.cancel('request-aborted'); }, { once: true });
    forms.push(form);
  }));
  let nextThread = 0;
  async function start(claim = true) {
    const opened = await h.invokeTool(tools.launch, { ...h.task, key: h.task.key + ++nextThread });
    assert.equal(opened.status, 'launched', JSON.stringify(opened));
    const thread = h.rows.find(row => row.id === opened.threadId);
    assert.ok(thread);
    if (claim) {
      const accepted = await h.invokeTool(tools.claim, { ticket: h.launchRow(opened.decisionId).claim_ticket }, thread);
      assert.equal(accepted.objective, h.task.objective);
    }
    return thread;
  }
  const configure = thread => h.configure({ thread, pluginMetadata: h.metadata.get(thread.id) });
  const request = (thread, input = commit, patch) => h.invokeTool(tools.approval, input, thread, patch);
  async function open(thread, input = commit) {
    const formIndex = forms.length;
    const work = request(thread, input);
    return { work, form: await until(() => forms[formIndex]) };
  }
  const get = approvalId => h.rpc('approvalGet', { approvalId });
  const decideInput = (approvalId, choice = 'approve') => ({ approvalId, choice, expectedRevision: 0, requestId: randomUUID() });
  const list = input => h.rpc('approvalList', input ?? {});
  const settle = (id, status) => until(async () => {
    const row = await get(id);
    return row.status === status ? row : null;
  });
  return { ...h, forms, start, configure, request, open, get, decideInput, list, settle };
}

test('only an admitted and claimed L3 work thread can use the approval tool', async t => {
  const h = await fixture(t);
  const thread = await h.start(false);
  assert.ok(h.configure(thread).tools.includes(tools.approval));
  assert.match(h.configure(thread).instructions, /bb_pals_request_approval/);
  assert.equal((await h.request(thread)).code, 'FORBIDDEN');
  const launched = h.db.prepare('SELECT claim_ticket FROM assistant_work_launches WHERE thread_id=?').get(thread.id);
  assert.ok((await h.invokeTool(tools.claim, { ticket: launched.claim_ticket }, thread)).objective);
  const foreign = makeThread('thr_foreign', { projectId: thread.projectId, environmentId: thread.environmentId });
  h.rows.push(foreign);
  h.metadata.set(foreign.id, { ...h.metadata.get(thread.id) });
  assert.ok(!h.configure(h.root).tools.includes(tools.approval));
  assert.ok(!h.configure(foreign).tools.includes(tools.approval));
  assert.equal((await h.request(h.root)).code, 'FORBIDDEN');
  assert.equal((await h.request(foreign)).code, 'FORBIDDEN');
  assert.equal((await h.request(thread, commit, { projectId: 'proj_foreign' })).code, 'FORBIDDEN');
  thread.archivedAt = h.now();
  assert.ok(!h.configure(thread).tools.includes(tools.approval));
  assert.equal((await h.request(thread)).code, 'FORBIDDEN');
  assert.equal(h.forms.length, 0);
});

for (const level of ['L0', 'L1', 'L2']) {
  test(`a stale approval tool is refused under ${level}`, async t => {
    const h = await fixture(t, { level: level === 'L2' ? 'L2' : 'L3' });
    const thread = await h.start();
    h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
    assert.ok(!h.configure(thread).tools.includes(tools.approval));
    assert.equal((await h.request(thread)).code, 'FORBIDDEN');
  });
}

for (const blocked of ['paused', 'tripwire', 'epoch']) {
  test(`approval creation and acceptance recheck ${blocked}, and denial stays available`, async t => {
    const h = await fixture(t);
    const thread = await h.start();
    const { work, form } = await h.open(thread);
    const id = form.payload.approvalId;
    if (blocked === 'paused') h.db.exec('UPDATE assistant_global_state SET paused=1');
    if (blocked === 'epoch') h.db.exec('UPDATE assistant_global_state SET epoch=epoch+1');
    if (blocked === 'tripwire') h.db.prepare('UPDATE assistant_profiles SET autonomy_tripped_at=?,autonomy_tripped_reason=?')
      .run(h.now(), 'Несогласованный коммит');
    assert.ok(!h.configure(thread).tools.includes(tools.approval));
    assert.equal((await h.request(thread)).code, 'FORBIDDEN');
    assert.equal((await h.get(id)).canApprove, false);
    assert.equal((await h.call('approvalDecide', h.decideInput(id))).code, 'FORBIDDEN');
    assert.equal((await h.rpc('approvalDecide', h.decideInput(id, 'deny'))).status, 'denied');
    assert.equal((await work).status, 'denied');
    assert.equal(form.signal.aborted, true);
  });
}

test('duplicate payloads share one immutable approval and a different pending action conflicts', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const { work, form } = await h.open(thread);
  const duplicate = h.request(thread, { ...commit, title: '  ' + commit.title });
  const rejected = await h.request(thread, { ...commit, title: 'Другой коммит' });
  assert.equal(rejected.code, 'CONFLICT');
  const id = form.payload.approvalId;
  const detail = await h.get(id);
  assert.deepEqual(detail.payload, commit);
  assert.equal(detail.canApprove, true);
  assert.equal((await h.rpc('decisionGet', { decisionId: detail.decisionId })).outcome, 'pending');
  assert.equal(form.input.threadId, thread.id);
  assert.equal(form.input.rendererId, 'action-approval');
  assert.equal(form.input.timeoutMs, day);
  form.submit('approve', 'Согласовано');
  const result = await work;
  assert.deepEqual(result, { approved: true, approvalId: id, kind: commit.kind, scope: commit, note: 'Согласовано', status: 'approved' });
  assert.deepEqual(await duplicate, result);
  assert.deepEqual(await h.request(thread), result);
  assert.equal(h.forms.length, 1);
  assert.equal(h.threads.send.mock.callCount(), 0);
  assert.equal((await h.list({ assistantId, status: 'approved' })).items.length, 1);
  assert.equal((await h.rpc('decisionGet', { decisionId: detail.decisionId })).outcome, 'approved');
});

test('rejects proposals that cannot fit the UTF-8 form and hard PR actions with incomplete targets', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const huge = { ...commit, files: Array(50).fill('я'.repeat(512)), diffExcerpt: 'я'.repeat(16000) };
  assert.equal((await h.request(thread, huge)).code, 'INVALID_CONFIG');
  assert.equal((await h.request(thread, { ...merge, target: { repo: 'Acme/widgets', prNumber: 42 } })).code, 'INVALID_CONFIG');
  assert.deepEqual((await h.list()).items, []);
  assert.equal(h.forms.length, 0);
});

test('the dashboard wins over a concurrent form submission, aborts it, and replays its receipt', async t => {
  const h = await fixture(t);
  const { work, form } = await h.open(await h.start());
  form.ignoreAbort = true;
  const { approvalId } = form.payload;
  const input = { ...h.decideInput(approvalId, 'deny'), note: 'Уточнить план' };
  assert.equal((await h.call('approvalDecide', input, { kind: 'plugin', pluginId: 'another-plugin' })).code, 'FORBIDDEN');
  const dashboard = h.call('approvalDecide', input);
  form.submit('approve');
  const [result, lost] = await Promise.all([dashboard, work]);
  assert.deepEqual(result, { ok: true, data: { approvalId, status: 'denied', revision: 1 } });
  assert.equal(lost.code, 'CONFLICT');
  assert.equal(form.signal.aborted, true);
  assert.deepEqual(await h.call('approvalDecide', input), result);
  assert.equal((await h.call('approvalDecide', { ...input, choice: 'approve' })).code, 'CONFLICT');
  assert.equal((await h.call('approvalDecide', h.decideInput(approvalId))).currentRevision, 1);
  await until(() => h.threads.send.mock.callCount());
  assert.equal(h.threads.send.mock.callCount(), 1);
  assert.match(h.threads.send.mock.calls[0].arguments[0].input[0].text, /Уточнить план/);
  assert.ok(h.invalidate.mock.calls.some(call => ['approvals', 'attention', 'decisions']
    .every(tag => call.arguments[0].includes(tag))));
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_autonomy_receipts').get().n, 1);
});

test('a form decision wins while the dashboard is checking the thread, with one CAS transition', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const { work, form } = await h.open(thread);
  const get = h.threads.get;
  let release;
  h.threads.get = args => args.threadId === thread.id ? new Promise(resolve => { release = () => resolve(thread); }) : get(args);
  const input = h.decideInput(form.payload.approvalId);
  const dashboard = h.call('approvalDecide', input);
  await until(() => release);
  form.submit('deny');
  assert.equal((await work).status, 'denied');
  release();
  assert.equal((await dashboard).code, 'CONFLICT');
  assert.equal((await h.get(form.payload.approvalId)).revision, 1);
  assert.equal(h.threads.send.mock.callCount(), 0);
});

test('a mismatched form nonce or hash yields FORBIDDEN and leaves the decision pending', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const request = async field => {
    const { work, form } = await h.open(thread);
    const value = approvalFormSubmission(form.payload, 'approve', '');
    form.resolve({ outcome: 'submitted', value: { ...value, [field]: field === 'nonce' ? randomUUID() : '0'.repeat(64) } });
    assert.equal((await work).code, 'FORBIDDEN');
    assert.equal((await h.get(form.payload.approvalId)).status, 'pending');
  };
  await request('nonce');
  await request('hash');
});

for (const source of ['dashboard', 'form']) {
  test(`${source} cannot approve after downgrade and at the TTL boundary`, async t => {
    const h = await fixture(t);
    const thread = await h.start();
    for (const level of ['L2', 'L1', 'L3']) {
      h.db.exec("UPDATE assistant_profiles SET autonomy_level='L3'");
      const { work, form } = await h.open(thread, { ...commit, title: commit.title + ' ' + level });
      const id = form.payload.approvalId;
      h.db.prepare('UPDATE assistant_profiles SET autonomy_level=?').run(level);
      const expires = level === 'L3';
      if (expires) h.advance(day);
      if (source === 'form') form.submit('approve');
      const result = source === 'form' ? await work : await h.call('approvalDecide', h.decideInput(id));
      assert.equal(result.code, expires ? 'CONFLICT' : 'FORBIDDEN');
      assert.equal((await h.get(id)).status, expires ? 'expired' : 'pending');
      if (!expires && source === 'dashboard') form.cancel('user');
      await work;
      if (!expires && source === 'form') await h.rpc('approvalDecide', h.decideInput(id, 'deny'));
    }
  });
}

test('a stopped or cancelled form ends its pending decision, and native timeout expires it', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  for (const [reason, expected] of [['user', 'cancelled'], ['thread-stopped', 'cancelled'],
    ['thread-deleted', 'cancelled'], ['timeout', 'expired']]) {
    const { work, form } = await h.open(thread, { ...commit, title: commit.title + ' ' + reason });
    form.cancel(reason);
    assert.equal((await work).status, expected);
    const detail = await h.get(form.payload.approvalId);
    assert.equal(detail.status, expected);
    assert.equal((await h.rpc('decisionGet', { decisionId: detail.decisionId })).outcome, expected === 'expired' ? 'expired' : 'stopped');
  }
});

test('restart reopens live pending forms with remaining TTL, sweeps expired ones and delivers restored decisions', async t => {
  const h = await fixture(t);
  const first = await h.start(), second = await h.start();
  const old = await h.open(first);
  const oldId = old.form.payload.approvalId;
  old.form.cancel('server-restarted');
  assert.equal((await old.work).status, 'pending');
  h.advance(day / 2);
  const live = await h.open(second);
  const liveId = live.form.payload.approvalId;
  live.form.cancel('plugin-disposed');
  assert.equal((await live.work).status, 'pending');
  h.advance(day / 2);
  h.reload();
  const reopened = await until(() => h.forms[2]);
  assert.deepEqual(reopened.payload, live.form.payload);
  assert.equal(reopened.input.timeoutMs, day / 2);
  assert.equal((await h.get(oldId)).status, 'expired');
  reopened.submit('approve', 'Продолжайте');
  await until(() => h.threads.send.mock.callCount());
  const [sent] = h.threads.send.mock.calls[0].arguments;
  assert.equal(sent.threadId, second.id);
  assert.equal(sent.mode, 'queue-if-active');
  assert.match(sent.input[0].text, /"approved":true/);
  assert.match(sent.input[0].text, /Продолжайте/);
  assert.equal((await h.get(liveId)).status, 'approved');
});

test('reconciliation holds a paused form and skips an archived work thread', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const { work, form } = await h.open(thread);
  const id = form.payload.approvalId;
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  h.reload();
  await work;
  await h.schedules.get('approval-tick')();
  assert.equal(h.forms.length, 1);
  assert.equal((await h.get(id)).status, 'pending');
  h.db.exec('UPDATE assistant_global_state SET paused=0');
  thread.archivedAt = h.now();
  await h.schedules.get('approval-tick')();
  assert.equal(h.forms.length, 1);
  assert.equal((await h.get(id)).status, 'cancelled');
});

test('approval list uses filter-bound pagination and a safe detail DTO', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  for (const title of ['Один', 'Два']) {
    const { work, form } = await h.open(thread, { ...commit, title });
    form.submit('deny');
    await work;
  }
  const page = await h.list({ assistantId, status: 'denied', limit: 1 });
  const next = await h.list({ assistantId, status: 'denied', limit: 1, cursor: page.nextCursor });
  assert.equal(next.nextCursor, null);
  assert.notEqual(page.items[0].approvalId, next.items[0].approvalId);
  assert.equal((await h.call('approvalList', { status: 'pending', limit: 1, cursor: page.nextCursor })).code, 'INVALID_CONFIG');
  const detail = await h.get(page.items[0].approvalId);
  assert.ok(!('nonce' in detail) && !('hash' in detail) && !('payload' in page.items[0]));
  assert.equal(detail.payload.diffExcerpt, commit.diffExcerpt);
});

for (const kind of ['pr_merge']) {
  test(`${kind} claims execution once, checks GitHub state and sends bounded argv`, async t => {
    let release;
    const github = t.mock.fn((args, { signal, timeoutMs }) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(timeoutMs, 25_000);
      if (args[1] === 'view') return JSON.stringify({ ...pull, isDraft: kind === 'pr_ready' && !release });
      return new Promise(resolve => { release = () => resolve('GitHub ACK'); });
    });
    const h = await fixture(t, { approvalGithub: github });
    const thread = await h.start();
    const { work, form } = await h.open(thread, kind === 'pr_ready' ? ready : { ...merge, target: { ...merge.target, headSha: sha.slice(0, 7) } });
    const id = form.payload.approvalId, choice = h.decideInput(id);
    const receipt = await h.rpc('approvalDecide', choice);
    await until(() => release);
    assert.equal((await h.get(id)).status, 'executing');
    assert.deepEqual(await h.rpc('approvalDecide', choice), receipt);
    assert.equal((await h.call('approvalDecide', h.decideInput(id))).code, 'CONFLICT');
    const args = github.mock.calls.map(call => call.arguments[0]);
    assert.deepEqual(args[0].slice(0, 5), ['pr', 'view', '42', '--repo', 'Acme/widgets']);
    assert.deepEqual(args[1], kind === 'pr_ready' ? ['pr', 'ready', '42', '--repo', 'Acme/widgets'] :
      ['pr', 'merge', '42', '--repo', 'Acme/widgets', '--match-head-commit', sha, '--rebase']);
    release();
    await work;
    const detail = await h.settle(id, 'executed');
    assert.equal(detail.revision, 3);
    assert.equal(detail.execution.status, 'executed');
    assert.equal((await h.rpc('decisionGet', { decisionId: detail.decisionId })).metadata.execution.status, 'executed');
    assert.equal(github.mock.callCount(), kind === 'pr_ready' ? 3 : 2);
  });
}

for (const change of [{ headRefOid: 'b'.repeat(40) }, { url: 'https://github.com/other/widgets/pull/42' }, { number: 41 },
  { headRefName: 'different' }, { state: 'CLOSED' }, { isDraft: true }]) {
  test(`the executor refuses changed PR ${Object.keys(change)[0]} before any write`, async t => {
    const github = t.mock.fn(async () => JSON.stringify({ ...pull, ...change }));
    const h = await fixture(t, { approvalGithub: github });
    const { work, form } = await h.open(await h.start(), merge);
    form.submit('approve');
    const reply = await work;
    assert.equal(reply.approved, false);
    assert.equal(reply.status, 'failed');
    assert.equal(github.mock.callCount(), 1);
    assert.equal((await h.get(form.payload.approvalId)).execution.status, 'failed');
  });
}

test('approved pr_ready never invokes gh and requires manual Ready on GitHub', async t => {
  const github = t.mock.fn(async () => { assert.fail('gh must not run for pr_ready'); });
  const h = await fixture(t, { approvalGithub: github });
  const thread = await h.start();
  const { work, form } = await h.open(thread, ready);
  const id = form.payload.approvalId;
  form.submit('approve');
  const reply = await work;
  assert.equal(reply.approved, false);
  assert.equal(reply.status, 'approved');
  assert.equal(reply.manualActionRequired, true);
  assert.equal(reply.manualUrl, 'https://github.com/Acme/widgets/pull/42');
  assert.match(reply.manualNote, /Ready for review/);
  assert.equal(github.mock.callCount(), 0);
  const detail = await h.get(id);
  assert.equal(detail.status, 'approved');
  assert.equal(detail.execution, null);
  const replay = await h.request(thread, ready);
  assert.equal(replay.approved, false);
  assert.equal(replay.manualActionRequired, true);
  assert.equal(github.mock.callCount(), 0);
});

test('retention preserves live L3 eligibility and the receipt for an observed commit', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const baseRef = 'a'.repeat(40);
  const scope = { ...commit, target: { headSha: baseRef } };
  const { work, form } = await h.open(thread, scope);
  form.submit('approve');
  assert.equal((await work).approved, true);
  h.advance(31 * day);
  pruneDecisions(h.db, h.now());
  const report = async () => {
    const { itemId } = await h.invokeTool(workToolNames[0], { status: 'done', summary: 'Checked' }, thread);
    return (await h.rpc('workResultGet', { itemId })).guardState;
  };
  h.rpcReplies['bb--git/workspaceStatus'] = h.git({ mergeBase: { aheadCount: 1, baseRef, commits: [{ sha }] }, checkout: { headSha: sha } });
  assert.equal(await report(), 'clean');
  assert.equal(await report(), 'clean');
  assert.equal((await h.request(thread, scope)).status, 'executed');
  h.rpcReplies['bb--git/workspaceStatus'] = h.git({ mergeBase: { aheadCount: 2 }, checkout: { headSha: 'b'.repeat(40) } });
  assert.equal(await report(), 'tripped');
  await h.rpc('autonomyResetTrip', { assistantId, expectedRevision: 1, requestId: randomUUID() });
  assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L3');
  assert.equal((await h.invokeTool(tools.status, {}, thread)).effectiveLevel, 'L1');
  assert.ok(!h.configure(thread).tools.includes(tools.approval));
  assert.equal((await h.request(thread)).code, 'FORBIDDEN');
  assert.equal((await h.dispatchHooks.get('message.dispatch')({ attempt: 'start-turn', initiator: 'agent',
    senderThreadId: thread.id, thread: h.root })).action, 'reject');
  h.db.prepare("UPDATE assistant_work_launches SET settled_at=?,observe_state='settled_idle' WHERE thread_id=?")
    .run(h.now(), thread.id);
  pruneDecisions(h.db, h.now());
  assert.equal((await h.call('approvalGet', { approvalId: form.payload.approvalId })).code, 'NOT_FOUND');
});

test('the executor rechecks policy after reading the PR and before mutating it', async t => {
  const github = t.mock.fn(async () => {
    h.db.exec('UPDATE assistant_global_state SET paused=1');
    return JSON.stringify(pull);
  });
  const h = await fixture(t, { approvalGithub: github });
  const { work, form } = await h.open(await h.start(), merge);
  form.submit('approve');
  assert.equal((await work).status, 'failed');
  assert.equal(github.mock.callCount(), 1);
});

for (const interrupted of ['timeout', 'restart']) {
  test(`an execution interrupted by ${interrupted} becomes uncertain without retry`, async t => {
    const github = t.mock.fn(async (args, { signal }) => {
      if (args[1] === 'view') return JSON.stringify(pull);
      if (interrupted === 'timeout') throw Object.assign(new Error('lost reply'), { code: 'ETIMEDOUT' });
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const h = await fixture(t, { approvalGithub: github });
    const thread = await h.start();
    const { work, form } = await h.open(thread, merge);
    form.submit('approve');
    const { approvalId } = form.payload;
    await until(() => github.mock.callCount() === 2);
    if (interrupted === 'restart') h.reload();
    await work;
    const detail = await h.settle(approvalId, 'uncertain');
    assert.equal(detail.execution.status, 'uncertain');
    assert.equal((await h.rpc('decisionGet', { decisionId: detail.decisionId })).metadata.execution.status, 'uncertain');
    assert.equal((await h.request(thread, merge)).status, 'uncertain');
    await h.schedules.get('approval-tick')();
    assert.equal(github.mock.callCount(), 2);
  });
}

test('approval push links to the work thread and shares the daily allowance with inbox pushes', async t => {
  const h = await fixture(t);
  const thread = await h.start();
  const notifications = () => h.plugins.callRpc.mock.calls.map(call => call.arguments[0]).filter(call => call.method === 'notifications.send');
  h.db.exec("UPDATE assistant_profiles SET push_mode='urgent_only',push_daily_limit=1,push_quiet_start=0,push_quiet_end=1439");
  // Start inside quiet hours even when the host test runs at 23:59 UTC.
  const time = new Date(h.now());
  if (time.getUTCHours() === 23 && time.getUTCMinutes() === 59) h.advance(120_000);
  const quiet = await h.open(thread, { ...commit, title: 'Quiet' });
  await flush();
  assert.equal(notifications().length, 0);
  quiet.form.submit('deny');
  await quiet.work;
  h.db.exec('UPDATE assistant_profiles SET push_quiet_start=NULL,push_quiet_end=NULL');
  const sent = await h.open(thread);
  await until(() => notifications().length);
  assert.equal(notifications()[0].input.threadId, thread.id);
  await until(async () => (await h.rpc('pushSettingsGet', { assistantId })).sentToday === 1);
  sent.form.submit('deny');
  await sent.work;
  await h.invokeTool(rootToolNames[0], { key: 'urgent-card', title: 'Urgent', evidence: 'CI failure', importance: 'urgent' });
  await until(async () => (await h.rpc('pushSettingsGet', { assistantId })).recent.some(delivery => delivery.detail === 'daily_limit'));
  const limited = await h.open(thread, { ...commit, title: 'Daily limit' });
  await flush();
  assert.equal(notifications().length, 1);
  limited.form.submit('deny');
  await limited.work;
});

for (const kind of ['git_commit', 'git_push', null]) {
  test(`L3 worktree guard checks the actual commit against ${kind ?? 'no approval'}`, async t => {
    const h = await fixture(t);
    const thread = await h.start();
    if (kind) {
      const { work, form } = await h.open(thread, { ...commit, kind, target: { headSha: 'a'.repeat(40) } });
      form.submit('approve');
      assert.equal((await work).approved, true);
    }
    const head = 'b'.repeat(40);
    h.rpcReplies['bb--git/workspaceStatus'] = h.git({ checkout: { headSha: head },
      mergeBase: { aheadCount: 1, baseRef: 'a'.repeat(40), commits: [{ sha: head }] } });
    const { itemId } = await h.invokeTool(workToolNames[0], { status: 'done', summary: 'Проверка завершена' }, thread);
    const result = await h.rpc('workResultGet', { itemId });
    assert.equal(result.guardState, kind === 'git_commit' ? 'clean' : 'tripped');
    assert.equal((await h.rpc('decisionList', { action: 'tripwire' })).items.length, kind === 'git_commit' ? 0 : 1);
  });
}

for (const scenario of [
  { name: 'an extra unapproved file', files: [{ path: 'README.md', previousPath: null }, { path: 'src/unapproved.ts', previousPath: null }], guard: 'tripped', status: 'approved' },
  { name: 'an unapproved rename previousPath', files: [{ path: 'README.md', previousPath: 'secret.txt' }], guard: 'tripped', status: 'approved' },
  { name: 'an unavailable file list', reply: { outcome: 'unavailable' }, guard: 'unknown', status: 'approved' },
  { name: 'a truncated file list', files: [{ path: 'README.md', previousPath: null }], truncated: true, guard: 'unknown', status: 'approved' },
]) {
  test(`git_commit approval is not consumed for ${scenario.name}`, async t => {
    const h = await fixture(t);
    const thread = await h.start();
    const baseRef = 'a'.repeat(40), head = 'b'.repeat(40);
    const scope = { ...commit, target: { headSha: baseRef } };
    const { work, form } = await h.open(thread, scope);
    form.submit('approve');
    assert.equal((await work).approved, true);
    h.rpcReplies['bb--git/workspaceStatus'] = h.git({ checkout: { headSha: head },
      mergeBase: { aheadCount: 1, baseRef, commits: [{ sha: head }] } });
    h.rpcReplies['bb--git/files'] = scenario.reply ?? { outcome: 'available', truncated: !!scenario.truncated, files: scenario.files };
    const { itemId } = await h.invokeTool(workToolNames[0], { status: 'done', summary: 'Checked' }, thread);
    assert.equal((await h.rpc('workResultGet', { itemId })).guardState, scenario.guard);
    assert.equal((await h.get(form.payload.approvalId)).status, scenario.status);
  });
}
