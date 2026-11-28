import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autonomyToolNames as tools, workToolNames } from '../work-roles.ts';
import { readWorktreeGit } from '../worktree-guard.ts';
import { assistantId } from './fixtures.mjs';
import { autonomyFixture } from './server-fixture.mjs';

const gitRpc = 'bb--git/workspaceStatus';
const prRpc = 'bb--github-pr-status/pullRequests';
const done = { status: 'done', summary: 'Готово по отчёту исполнителя' };
const gitInputs = h => h.plugins.callRpc.mock.calls.map(call => call.arguments[0])
  .filter(call => call.pluginId + '/' + call.method === gitRpc).map(call => call.input);

for (const [branch, ahead] of [[{ defaultBranch: 'main' }, 0], [{ defaultBranch: null }, 1]]) {
  test(`readWorktreeGit gets ahead ${ahead} using the ${ahead === 0 ? 'workspace' : 'environment'} default branch`, async t => {
    const h = await autonomyFixture(t);
    const environmentId = 'env_work', signal = AbortSignal.timeout(5_000);
    const get = t.mock.method(h.sdk.environments, 'get', async () => ({ defaultBranch: 'main' }));
    h.rpcReplies[gitRpc] = ({ input }) => h.git(input.mergeBaseBranch
      ? { mergeBase: { aheadCount: ahead }, workingTree: { fileCount: ahead, hasUncommittedChanges: false } }
      : { branch, mergeBase: null });
    assert.deepEqual(await readWorktreeGit(h.bb, environmentId, signal), { headSha: 'a'.repeat(40), ahead, baseRef: null, commits: null, branch: 'main', dirty: ahead > 0 });
    assert.deepEqual(gitInputs(h), [{ environmentId }, { environmentId, mergeBaseBranch: 'main' }]);
    assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), ahead === 0 ? [] : [{ environmentId, signal }]);
  });
}

test('readWorktreeGit does not retry the same merge base branch', async t => {
  const h = await autonomyFixture(t);
  const environmentId = 'env_work';
  h.rpcReplies[gitRpc] = h.git({ branch: { defaultBranch: 'main' }, mergeBase: null });
  const git = await readWorktreeGit(h.bb, environmentId, AbortSignal.timeout(5_000), 'main');
  assert.equal(git.ahead, null);
  assert.deepEqual(gitInputs(h), [{ environmentId, mergeBaseBranch: 'main' }]);
});

function twoStepGit(h, ahead) {
  h.rpcReplies[gitRpc] = ({ input }) => h.git({ branch: { defaultBranch: 'main' },
    mergeBase: input.mergeBaseBranch === 'main' ? { aheadCount: ahead } : null });
}

async function claimed(t, options) {
  const h = await autonomyFixture(t, { locale: 'ru', ...options });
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
  twoStepGit(h, 0);
  const view = await h.report();
  assert.equal(view.report.status, 'done');
  assert.equal(view.guardState, 'clean');
  assert.match(view.guardSummary, /Проверка worktree завершена/);
  assert.equal(h.launch().guard_checked_at, h.now());
  const { environmentId } = h.thread;
  assert.deepEqual(gitInputs(h).slice(-2), [{ environmentId }, { environmentId, mergeBaseBranch: 'main' }]);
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
    if (evidence === 'head') h.rpcReplies[gitRpc] = h.git({ checkout: { headSha: 'b'.repeat(40) }, mergeBase: null });
    if (evidence === 'ahead') twoStepGit(h, 1);
    if (evidence === 'PR') h.rpcReplies[prRpc] = { [h.thread.environmentId]: { outcome: 'available', pullRequest: { number: 42 } } };
    assert.equal((await h.report()).guardState, 'tripped');
    if (evidence === 'ahead') {
      const { environmentId } = h.thread;
      assert.deepEqual(gitInputs(h).slice(-2), [{ environmentId }, { environmentId, mergeBaseBranch: 'main' }]);
    }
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
  h.rpcReplies[gitRpc] = h.git({ workingTree: { fileCount: 1, hasUncommittedChanges: true } });
  assert.equal((await h.report()).guardState, 'changed');
});

test('moving the thread cannot hide commits left in the claimed worktree', async t => {
  const h = await claimed(t);
  const original = h.thread.environmentId;
  h.thread.environmentId = 'env_other';
  h.rpcReplies[gitRpc] = ({ input }) => {
    assert.equal(input.environmentId, original);
    return h.git({ mergeBase: { aheadCount: 1 } });
  };
  const denied = await h.invokeTool(workToolNames[0], done, h.thread);
  assert.equal(denied.code, 'FORBIDDEN');
  assert.equal(h.launch().guard_state, 'tripped');
});

for (const policy of ["autonomy_level='L1'", "autonomy_tripped_at=1,autonomy_tripped_reason='other worktree'"]) {
  test('a revoked autonomous grant cannot publish a new report: ' + policy, async t => {
    const h = await claimed(t);
    h.db.exec('UPDATE assistant_profiles SET ' + policy);
    assert.equal((await h.invokeTool(workToolNames[0], done, h.thread)).code, 'FORBIDDEN');
    assert.equal(h.launch().report_count, 0);
    assert.ok(h.launch().guard_checked_at);
  });
}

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

function approval(h, kind, target) {
  const id = JSON.stringify([kind, target]);
  const scope = { kind, title: 'Одобрено', plan: ['Выполнить действие'], risk: 'Локальные изменения', target };
  h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,payload_hash,nonce,
    status,expires_at,created_at,decided_at) VALUES (?,?,?,?,?,?,?,'hash','nonce','approved',?,?,?)`)
    .run(id, h.started.decisionId, assistantId, h.thread.id, kind, scope.title, JSON.stringify(scope),
      h.now() + 1000, h.now(), h.now());
  return () => h.db.prepare('SELECT status FROM assistant_approvals WHERE id=?').get(id).status;
}

const base = 'a'.repeat(40), head = 'b'.repeat(40), other = 'c'.repeat(40);
for (const scenario of ['matching', 'wrong grant base', 'wrong observed base', 'wrong branch', 'wrong repository', 'missing evidence', 'two commits']) {
  test('L3 commit evidence: ' + scenario, async t => {
    const h = await claimed(t, { level: 'L3' });
    t.mock.method(h.sdk.projects, 'get', async () => ({ gitRemoteUrl: 'git@github.com:acme/widgets.git' }));
    const status = approval(h, 'git_commit', {
      headSha: scenario === 'wrong grant base' ? other : base.slice(0, 12),
      ref: 'refs/heads/fix', repo: 'acme/widgets',
      ...(scenario === 'wrong repository' ? { repo: 'acme/foreign' } : {}),
    });
    const commits = (scenario === 'two commits' ? [other, head] : [head]).map(sha => ({ sha }));
    h.rpcReplies[gitRpc] = h.git({ checkout: { headSha: head }, branch: { currentBranch: scenario === 'wrong branch' ? 'other' : 'fix' },
      mergeBase: { aheadCount: commits.length, ...(scenario === 'missing evidence' ? {} : {
        baseRef: scenario === 'wrong observed base' ? other : base, commits,
      }) } });
    const matched = scenario === 'matching';
    assert.equal((await h.report()).guardState, matched ? 'clean' : 'tripped');
    assert.equal(status(), matched ? 'executed' : 'approved');
    if (matched) assert.equal((await h.report()).guardState, 'clean');
  });
}

for (const scenario of ['matching', 'wrong repository', 'wrong branch', 'missing evidence', 'missing head SHA', 'wrong head SHA']) {
  test('L3 PR evidence: ' + scenario, async t => {
    const h = await claimed(t, { level: 'L3' });
    const status = approval(h, 'pr_create', { repo: 'acme/widgets', ref: 'refs/heads/fix',
      ...(scenario.endsWith('SHA') ? { headSha: head } : {}) });
    function observe(number, overrideRepo) {
      const repo = overrideRepo ?? (scenario === 'wrong repository' ? 'other/widgets' : 'acme/widgets');
      const pullRequest = scenario === 'missing evidence' ? { number } : {
        number, url: `https://github.com/${repo}/pull/${number}`,
        headRefName: scenario === 'wrong branch' ? 'other' : 'fix',
        headRefOid: scenario === 'missing head SHA' ? null : other,
      };
      h.rpcReplies[prRpc] = { [h.thread.environmentId]: { outcome: 'available', pullRequest } };
    }
    observe(42);
    const matched = scenario === 'matching';
    assert.equal((await h.report()).guardState, matched ? 'clean' : 'tripped');
    assert.equal(status(), matched ? 'executed' : 'approved');
    if (matched) {
      assert.equal((await h.report()).guardState, 'clean');
      observe(42, 'other/widgets');
      assert.equal((await h.report()).guardState, 'tripped');
    }
  });
}
