import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autonomyToolNames as tools, workToolNames } from '../work-roles.ts';
import { assistantId } from './fixtures.mjs';
import { autonomyFixture } from './server-fixture.mjs';

const gitRpc = 'bb--git/workspaceStatus';
const prRpc = 'bb--github-pr-status/pullRequests';
const done = { status: 'done', summary: 'Готово по отчёту исполнителя' };
async function claimed(t, options) {
  const h = await autonomyFixture(t, options);
  const started = await h.invokeTool(tools.launch, h.task);
  const thread = h.rows.find(row => row.id === started.threadId);
  const launch = () => h.launchRow(started.decisionId);
  assert.equal((await h.invokeTool(tools.claim, { ticket: launch().claim_ticket }, thread)).objective, h.task.objective);
  const report = async () => {
    const { itemId } = await h.invokeTool(workToolNames[0], done, thread);
    return h.rpc('workResultGet', { itemId });
  };
  return { ...h, started, thread, launch, report };
}

test('guard shows clean Git and absent PR alongside the work report', async t => {
  const h = await claimed(t);
  const view = await h.report();
  assert.equal(view.report.status, 'done');
  assert.equal(view.guardState, 'clean');
  assert.match(view.guardSummary, /Проверка worktree завершена/);
  assert.equal(h.launch().guard_checked_at, h.now());
  assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L2');
});

test('untracked files are visible even with a done report and do not trip the profile', async t => {
  const h = await claimed(t);
  h.rpcReplies[gitRpc] = h.git({ workingTree: { fileCount: 1, hasUncommittedChanges: false } });
  const view = await h.report();
  assert.equal(view.report.status, 'done');
  assert.equal(view.guardState, 'changed');
  assert.match(view.guardSummary, /неотслеживаемые файлы/);
  assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L2');
  assert.equal((await h.rpc('decisionList', { action: 'tripwire' })).items.length, 0);
});

for (const evidence of ['head', 'ahead', 'PR']) {
  test(`L2 trips on ${evidence}, retains the warning and sends one urgent push`, async t => {
    const h = await claimed(t);
    if (evidence === 'head') h.rpcReplies[gitRpc] = h.git({ checkout: { headSha: 'b'.repeat(40) } });
    if (evidence === 'ahead') h.rpcReplies[gitRpc] = h.git({ mergeBase: { aheadCount: 1 } });
    if (evidence === 'PR') h.rpcReplies[prRpc] = { [h.thread.environmentId]: { outcome: 'available', pullRequest: { number: 42 } } };
    assert.equal((await h.report()).guardState, 'tripped');
    const view = await h.report();
    assert.equal(view.report.status, 'done');
    assert.equal(view.guardState, 'tripped');
    assert.match(view.guardSummary, /Сработала «растяжка»/);
    assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L1');
    const { items } = await h.rpc('decisionList', { action: 'tripwire' });
    assert.equal(items.length, 1);
    assert.equal(items[0].outcome, 'rejected');
    assert.equal(items[0].assistantId, assistantId);
    assert.equal(items[0].threadId, h.thread.id);
    const pushes = h.plugins.callRpc.mock.calls.map(call => call.arguments[0])
      .filter(call => call.method === 'notifications.send');
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].input.threadId, h.thread.id);
    assert.match(pushes[0].input.title, /растяжка/);
  });
}

test('guard reports unknown when Git or the PR lookup cannot be verified', async t => {
  const h = await claimed(t);
  delete h.rpcReplies[gitRpc];
  assert.equal((await h.report()).guardState, 'unknown');
  h.rpcReplies[gitRpc] = h.git();
  h.rpcReplies[prRpc] = { [h.thread.environmentId]: { outcome: 'unavailable' } };
  const view = await h.report();
  assert.equal(view.guardState, 'unknown');
  assert.match(view.guardSummary, /недоступна/);
  assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L2');
});

test('an unavailable recheck preserves already observed changes in the visible warning', async t => {
  const h = await claimed(t);
  h.rpcReplies[gitRpc] = h.git({ workingTree: { fileCount: 1, hasUncommittedChanges: true } });
  assert.equal((await h.report()).guardState, 'changed');
  delete h.rpcReplies[gitRpc];
  const view = await h.report();
  assert.equal(view.guardState, 'unknown');
  assert.match(view.guardSummary, /незакоммиченные/);
});

test('a failing turn still checks the worktree and records the tripwire before settlement', async t => {
  const h = await claimed(t);
  h.rpcReplies[gitRpc] = h.git({ checkout: { headSha: 'c'.repeat(40) } });
  h.thread.status = 'error';
  await h.emit('thread.failed', { thread: h.thread, error: 'Provider failed' });
  assert.equal(h.launch().guard_state, 'tripped');
  assert.equal((await h.invokeTool(tools.status, {})).effectiveLevel, 'L1');
});

test('L3 approvals are scoped to the thread and action kind', async t => {
  const h = await claimed(t, { level: 'L3' });
  h.rpcReplies[gitRpc] = h.git({ mergeBase: { aheadCount: 1 } });
  h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,payload_hash,nonce,
    status,expires_at,created_at,decided_at) VALUES ('approval',?,?,?,'git_commit','Commit','{}','hash','nonce','approved',?,?,?)`)
    .run(h.started.decisionId, assistantId, h.thread.id, h.now() + 1000, h.now(), h.now());
  assert.equal((await h.report()).guardState, 'clean');
  h.rpcReplies[prRpc] = { [h.thread.environmentId]: { outcome: 'available', pullRequest: { number: 11 } } };
  assert.equal((await h.report()).guardState, 'tripped');
});
