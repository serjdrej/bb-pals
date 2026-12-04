import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { deferredTtlMs, ticketTtlMs } from '../dispatch-hook.ts';
import { autonomyToolNames as tools, rootToolNames, workToolNames } from '../work-roles.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { autonomyFixture } from './server-fixture.mjs';

const done = { status: 'done', summary: 'Диагностика завершена' };
const spawnFor = h => h.threads.spawn.mock.calls.at(-1).arguments[0];
const rowFor = (h, id) => h.rows.find(row => row.id === id);
const context = (h, thread) => ({ thread, pluginMetadata: h.metadata.get(thread.id) });
const event = { key: 'source-card', title: 'Сбой CI', evidence: 'Failure log' };

test('L2 admits a visible git-worktree start and releases the task only after a one-time Git claim', async t => {
  const h = await autonomyFixture(t, { locale: 'ru' });
  const card = await h.invokeTool(rootToolNames[0], event);
  assert.deepEqual(h.configure(context(h, h.root)).tools, [...rootToolNames, tools.status, tools.launch]);
  const result = await h.invokeTool(tools.launch, { ...h.task, sourceItemId: card.itemId });
  assert.equal(result.status, 'launched');
  const input = spawnFor(h), thread = rowFor(h, result.threadId), row = h.launchRow(result.decisionId);
  assert.equal(input.visibility, 'visible');
  assert.equal(input.permissionMode, 'accept-edits');
  assert.deepEqual(input.environment, { type: 'provider', environmentProviderId: 'git-worktree',
    machine: { type: 'existing', hostId: 'host_test' }, inputs: { branch: { kind: 'default' } } });
  assert.equal(input.model, 'test-model');
  assert.equal(input.prompt, `Вызови ${tools.claim}({ "ticket": "${row.claim_ticket}" }).`);
  assert.ok(!JSON.stringify(input).includes(h.task.objective) && !JSON.stringify(input).includes(h.task.expectedResult));
  assert.deepEqual(input.pluginMetadata, { kind: 'launched-thread', sourceAssistantId: assistantId,
    requestId: row.request_id, autonomy: 'L2', decisionId: result.decisionId, inboxItemId: card.itemId });
  assert.equal(row.state, 'linked');
  assert.equal((await h.rpc('decisionGet', { decisionId: result.decisionId })).threadId, thread.id);
  const configuration = h.configure(context(h, thread));
  assert.deepEqual(configuration.tools, [...workToolNames, tools.claim, tools.status]);
  assert.match(configuration.instructions, /только чтения/);
  assert.equal((await h.invokeTool(workToolNames[0], done, thread)).code, 'FORBIDDEN');
  assert.equal((await h.invokeTool(tools.claim, { ticket: row.claim_ticket })).code, 'FORBIDDEN');
  const returned = await Promise.all(Array.from({ length: 2 }, () =>
    h.invokeTool(tools.claim, { ticket: row.claim_ticket }, thread)));
  const success = returned.find(reply => !reply.code);
  assert.deepEqual(success, { title: h.task.title, objective: h.task.objective, expectedResult: h.task.expectedResult,
    mode: 'diagnose', source: { itemId: card.itemId, title: event.title, evidence: event.evidence,
      recommendation: null, sourceRef: { kind: 'chat' } } });
  assert.equal(returned.filter(reply => reply.code === 'FORBIDDEN').length, 1);
  assert.equal(h.launchRow(result.decisionId).baseline_head_sha, 'a'.repeat(40));
  assert.equal(h.launchRow(result.decisionId).claim_claimed_at, h.now());
  assert.equal((await h.invokeTool(tools.status, {}, thread)).effectiveLevel, 'L2');
  assert.equal((await h.invokeTool(tools.launch, h.task, thread)).code, 'FORBIDDEN');
});

test('claim works before the spawn response and its durable link survives an ACK loss', async t => {
  const h = await autonomyFixture(t);
  t.mock.method(h.threads, 'spawn', input => h.autoSpawn(input, { async afterDispatch(thread) {
    const row = h.launchRow(input.pluginMetadata.decisionId);
    assert.equal(row.state, 'submitting');
    const claimed = await h.invokeTool(tools.claim, { ticket: row.claim_ticket }, thread);
    assert.equal(claimed.objective, h.task.objective);
    throw Error('lost response');
  } }));
  const launched = await h.invokeTool(tools.launch, h.task);
  const row = h.launchRow(launched.decisionId);
  assert.equal(row.state, 'linked');
  assert.equal(launched.threadId, row.thread_id);
  assert.equal(launched.status, 'launched');
});

for (const [branches, base] of [
  [{ mergeBaseBranch: 'release', baseBranch: 'develop', defaultBranch: 'main' }, 'release'],
  [{ mergeBaseBranch: '', baseBranch: 'develop', defaultBranch: 'main' }, 'develop'],
  [{ baseBranch: null, defaultBranch: 'main' }, 'main'],
]) {
  test(`diagnostic claim requests Git status once against ${base}`, async t => {
    const h = await autonomyFixture(t);
    const get = h.sdk.environments.get;
    t.mock.method(h.sdk.environments, 'get', async args => ({ ...await get(args), ...branches }));
    h.rpcReplies['bb--git/workspaceStatus'] = ({ input }) => h.git({
      branch: { defaultBranch: 'main' }, mergeBase: input.mergeBaseBranch ? { aheadCount: 0 } : null,
    });
    const started = await h.invokeTool(tools.launch, h.task);
    const thread = rowFor(h, started.threadId);
    const controller = new AbortController();
    const claim = await h.invokeTool(tools.claim, { ticket: h.launchRow(started.decisionId).claim_ticket }, thread,
      { signal: controller.signal });
    assert.equal(claim.objective, h.task.objective);
    const reason = new Error('claim finished');
    controller.abort(reason);
    const inputs = h.plugins.callRpc.mock.calls.map(call => call.arguments[0])
      .filter(call => call.pluginId === 'bb--git' && call.method === 'workspaceStatus' && call.signal.reason === reason)
      .map(call => call.input);
    assert.deepEqual(inputs, [{ environmentId: thread.environmentId, mergeBaseBranch: base }]);
  });
}

test('lost ACK reserves capacity until reconciliation confirms the exact admitted thread', async t => {
  const h = await autonomyFixture(t, { maxParallel: 1 });
  const spawn = h.threads.spawn;
  t.mock.method(h.threads, 'spawn', input => h.autoSpawn(input, { afterDispatch() { throw Error('lost ACK'); } }));
  const result = await h.invokeTool(tools.launch, h.task);
  assert.equal(result.status, 'uncertain');
  assert.equal(h.launchRow(result.decisionId).state, 'submitting');
  assert.equal((await h.invokeTool(tools.status, {})).activeSlots, 1);
  h.threads.spawn = spawn;
  await h.tick();
  assert.equal(h.launchRow(result.decisionId).state, 'linked');
  assert.equal((await h.invokeTool(tools.status, {})).activeSlots, 1);
});

test('a confirmed 409 releases the reservation and revokes both tickets', async t => {
  const h = await autonomyFixture(t, { maxParallel: 1 });
  const spawn = h.threads.spawn;
  t.mock.method(h.threads, 'spawn', () => { throw Object.assign(Error('conflict'), { status: 409 }); });
  const failed = await h.invokeTool(tools.launch, h.task);
  assert.equal(failed.status, 'rejected');
  assert.equal(h.launchRow(failed.decisionId).state, 'failed');
  assert.equal(h.launchRow(failed.decisionId).claim_ticket, null);
  assert.equal(h.db.prepare('SELECT ticket FROM assistant_decisions WHERE id=?').get(failed.decisionId).ticket, null);
  assert.equal((await h.invokeTool(tools.status, {})).activeSlots, 0);
  h.threads.spawn = spawn;
  assert.equal((await h.invokeTool(tools.launch, h.task)).status, 'launched');
});

for (const reason of ['paused', 'epoch', 'expired', 'dirty', 'unavailable', 'unknown ahead', 'wrong environment', 'Send now']) {
  test(`diagnostic claim withholds the assignment for ${reason}`, async t => {
    const h = await autonomyFixture(t);
    if (reason === 'Send now') t.mock.method(h.threads, 'spawn', input => h.autoSpawn(input, { bypassHook: true }));
    const accepted = await h.invokeTool(tools.launch, h.task);
    const launch = h.launchRow(accepted.decisionId);
    const thread = reason === 'Send now' ? h.rows.at(-1) : rowFor(h, accepted.threadId);
    if (reason === 'paused') h.db.exec('UPDATE assistant_global_state SET paused=1');
    if (reason === 'epoch') h.db.exec('UPDATE assistant_global_state SET epoch=epoch+1');
    if (reason === 'expired') h.advance(ticketTtlMs + 1);
    if (reason === 'dirty') h.rpcReplies['bb--git/workspaceStatus'] = h.git({ workingTree: { fileCount: 1, hasUncommittedChanges: false } });
    if (reason === 'unavailable') delete h.rpcReplies['bb--git/workspaceStatus'];
    if (reason === 'unknown ahead') h.rpcReplies['bb--git/workspaceStatus'] = h.git({ mergeBase: null });
    if (reason === 'wrong environment') {
      const get = h.sdk.environments.get;
      h.sdk.environments.get = async args => ({ ...await get(args), isWorktree: false });
    }
    const claim = await h.invokeTool(tools.claim, { ticket: launch.claim_ticket }, thread);
    assert.equal(claim.code, ['unavailable', 'unknown ahead'].includes(reason) ? 'UNAVAILABLE' : 'FORBIDDEN');
    assert.equal(h.launchRow(accepted.decisionId).claim_claimed_at, null);
    assert.ok(!JSON.stringify(claim).includes(h.task.objective));
  });
}

test('L0 only creates event cards even through an old propose_thread tool, and L1 retains proposals', async t => {
  const h = await autonomyFixture(t, { level: 'L0' });
  h.db.exec("UPDATE assistant_profiles SET autonomy_tripped_at=1,autonomy_tripped_reason='previous trip'");
  assert.deepEqual(h.configure(context(h, h.root)).tools, rootToolNames.filter(name => name !== rootToolNames[1]).concat(tools.status));
  const proposal = { key: h.task.key, title: h.task.title, objective: h.task.objective, expectedResult: h.task.expectedResult };
  const old = await h.invokeTool(rootToolNames[1], proposal);
  assert.equal((await h.rpc('inboxGet', { itemId: old.itemId })).kind, 'event');
  h.db.exec('UPDATE assistant_profiles SET autonomy_tripped_at=NULL,autonomy_tripped_reason=NULL');
  const denied = await h.invokeTool(tools.launch, h.task);
  assert.equal(denied.status, 'rejected');
  assert.equal((await h.rpc('decisionGet', { decisionId: denied.decisionId })).policy, 'level');
  h.db.exec("UPDATE assistant_profiles SET autonomy_level='L1'");
  assert.deepEqual(h.configure(context(h, h.root)).tools, [...rootToolNames, tools.status]);
  const next = await h.invokeTool(rootToolNames[1], proposal);
  assert.equal((await h.rpc('inboxGet', { itemId: next.itemId })).kind, 'launch_proposal');
  assert.equal(h.threads.spawn.mock.callCount(), 0);
});

test('concurrent launches deduplicate and an autonomous work result cannot recursively start another', async t => {
  const h = await autonomyFixture(t);
  const results = await Promise.all([h.invokeTool(tools.launch, h.task), h.invokeTool(tools.launch, h.task)]);
  assert.deepEqual(results.map(row => row.status).sort(), ['launched', 'rejected']);
  const [accepted] = results.filter(row => row.status === 'launched');
  const thread = rowFor(h, accepted.threadId), row = h.launchRow(accepted.decisionId);
  await h.invokeTool(tools.claim, { ticket: row.claim_ticket }, thread);
  const { itemId } = await h.invokeTool(workToolNames[0], done, thread);
  const child = await h.invokeTool(tools.launch, { ...h.task, key: 'another-key', sourceItemId: itemId });
  assert.equal(child.status, 'rejected');
  assert.equal((await h.rpc('decisionGet', { decisionId: child.decisionId })).policy, 'loop');
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('launch rejects a foreign source without reserving a slot', async t => {
  const h = await autonomyFixture(t);
  const second = 'asst_' + randomUUID();
  await h.call('save', { ...profileInput, id: second });
  const { itemId } = await h.invokeTool(rootToolNames[0], event);
  h.db.prepare('UPDATE assistant_inbox_items SET assistant_id=? WHERE id=?').run(second, itemId);
  assert.equal((await h.invokeTool(tools.launch, { ...h.task, sourceItemId: itemId })).code, 'FORBIDDEN');
  assert.equal(h.threads.spawn.mock.callCount(), 0);
});

test('idle releases a slot and retries a deferred row exactly once across concurrent ticks', async t => {
  const h = await autonomyFixture(t, { maxParallel: 1 });
  const first = await h.invokeTool(tools.launch, h.task);
  const second = await h.invokeTool(tools.launch, { ...h.task, key: 'next' });
  assert.equal(second.status, 'deferred');
  assert.equal(second.deferredUntil, null);
  const duplicate = await h.invokeTool(tools.launch, { ...h.task, key: 'next' });
  assert.equal(duplicate.status, 'rejected');
  const thread = rowFor(h, first.threadId);
  thread.status = 'idle';
  await h.emit('thread.idle', { thread });
  for (let i = 0; i < 50 && h.threads.spawn.mock.callCount() < 2; i++) await delay(5);
  assert.equal(h.threads.spawn.mock.callCount(), 2);
  await Promise.all([h.tick(), h.tick()]);
  assert.equal(h.threads.spawn.mock.callCount(), 2);
  assert.equal(h.launchRow(second.decisionId).state, 'linked');
});

test('expiry creates an ordinary inbox card alongside the expired decision', async t => {
  const h = await autonomyFixture(t, { maxParallel: 1, locale: 'ru' });
  await h.invokeTool(tools.launch, h.task);
  const deferred = await h.invokeTool(tools.launch, { ...h.task, key: 'next' });
  assert.equal(deferred.status, 'deferred');
  h.advance(deferredTtlMs);
  await h.tick();
  assert.equal((await h.rpc('decisionGet', { decisionId: deferred.decisionId })).outcome, 'expired');
  const item = h.db.prepare("SELECT id FROM assistant_inbox_items WHERE kind='event'").get();
  const card = await h.rpc('inboxGet', { itemId: item.id });
  assert.equal(card.title, h.task.title);
  assert.equal(card.evidence, h.task.objective);
  assert.match(card.recommendation, /24 часа/);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('a cached quota can defer without dispatch and a policy save rechecks it immediately', async t => {
  const h = await autonomyFixture(t);
  h.db.prepare(`INSERT INTO assistant_quota_snapshots(resource_id,plugin_id,provider_id,host_id,status,remaining_pct,observed_at,fetched_at,raw_json)
    VALUES ('resource','provider-codex','codex','host_test','ok',2,?,?,'{}')`).run(h.now(), h.now());
  const deferred = await h.invokeTool(tools.launch, h.task);
  assert.equal(deferred.status, 'deferred');
  assert.ok(deferred.deferredUntil > h.now());
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  const saved = await h.rpc('autonomySave', { assistantId, expectedRevision: 0, requestId: randomUUID(), level: 'L2',
    dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 0, quotaAction: 'wait', respectQuiet: true, allowedTellThreads: [] });
  assert.equal(saved.quotaFloorPct, 0);
  for (let i = 0; i < 50 && h.threads.spawn.mock.callCount() === 0; i++) await delay(5);
  assert.equal(h.launchRow(deferred.decisionId).state, 'linked');
});

test('manual and autonomous launches cannot reserve the same inbox card twice', async t => {
  const h = await autonomyFixture(t);
  const { itemId } = await h.invokeTool(rootToolNames[0], event);
  const manual = { assistantId, itemId, requestId: randomUUID(), request: composerRequest, expectedItemRevision: 0 };
  const spawn = h.threads.spawn;
  let reached, release;
  const started = new Promise(resolve => { reached = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.mock.method(h.threads, 'spawn', async input => {
    assert.ok(!input.pluginSubmission);
    reached();
    await blocked;
    return spawn(input);
  });
  const pending = h.call('workStart', manual);
  await started;
  try {
    const auto = await h.invokeTool(tools.launch, { ...h.task, sourceItemId: itemId });
    assert.equal(auto.status, 'rejected');
    assert.equal((await h.rpc('decisionGet', { decisionId: auto.decisionId })).policy, 'loop');
  } finally { release(); }
  assert.ok((await pending).ok);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('manual workStart reuses the card link when an autonomous reservation wins', async t => {
  const h = await autonomyFixture(t);
  const { itemId } = await h.invokeTool(rootToolNames[0], event);
  const manual = { assistantId, itemId, requestId: randomUUID(), request: composerRequest, expectedItemRevision: 0 };
  let reached, release;
  const started = new Promise(resolve => { reached = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.mock.method(h.threads, 'spawn', input => h.autoSpawn(input, { async afterDispatch() {
    reached();
    await blocked;
  } }));
  const pending = h.invokeTool(tools.launch, { ...h.task, sourceItemId: itemId });
  await started;
  try { assert.equal((await h.call('workStart', manual)).code, 'LAUNCH_UNCERTAIN'); }
  finally { release(); }
  const accepted = await pending;
  assert.equal(accepted.status, 'launched');
  const result = await h.rpc('workStart', manual);
  assert.equal(result.reused, true);
  assert.equal(result.threadId, accepted.threadId);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

for (const stale of [false, true]) {
  test(stale ? 'reservation expires during a sustained BB outage' : 'confirmed binding mismatch releases reservation immediately', async t => {
    const h = await autonomyFixture(t, { maxParallel: 1, locale: 'ru' });
    t.mock.method(h.threads, 'spawn', input => h.autoSpawn(input, { afterDispatch() { throw Error('lost ACK'); } }));
    const result = await h.invokeTool(tools.launch, h.task);
    assert.equal(result.status, 'uncertain');
    const meta = h.threads.experimental_listPluginMetadata;
    t.mock.method(h.threads, 'experimental_listPluginMetadata', async ({ threadIds }) => {
      if (threadIds.some(id => id.startsWith('thr_auto_'))) throw Object.assign(Error('BB unavailable'), { status: 503 });
      return meta({ threadIds });
    });
    await h.tick();
    assert.equal(h.launchRow(result.decisionId).state, 'submitting');
    assert.equal((await h.invokeTool(tools.status, {})).activeSlots, 1);
    if (stale) h.advance(ticketTtlMs + 1);
    else {
      h.threads.experimental_listPluginMetadata = meta;
      h.metadata.delete(h.rows.at(-1).id);
    }
    await h.tick();
    const decision = await h.rpc('decisionGet', { decisionId: result.decisionId });
    assert.equal(decision.outcome, 'expired');
    assert.match(decision.reason, stale ? /Истёк срок сверки/ : /не подтвердил привязку/);
    assert.equal(h.launchRow(result.decisionId).state, 'failed');
    assert.equal(h.launchRow(result.decisionId).claim_ticket, null);
    assert.equal((await h.invokeTool(tools.status, {})).activeSlots, 0);
    assert.equal(h.threads.spawn.mock.callCount(), 1);
  });
}

test('quota sweeps revisit preflight only for a changed observation, known reset or expired sample', async t => {
  const h = await autonomyFixture(t);
  const branches = t.mock.method(h.sdk.projects, 'branches');
  const start = h.now();
  h.db.prepare(`INSERT INTO assistant_quota_snapshots(resource_id,plugin_id,provider_id,host_id,status,remaining_pct,
    observed_at,fetched_at,raw_json,resets_at) VALUES ('quota','provider','codex','host_test','ok',1,?,?,'[]',?)`)
    .run(start, start, start + 3 * 60_000);
  const result = await h.invokeTool(tools.launch, h.task);
  assert.equal(result.status, 'deferred');
  assert.equal(branches.mock.callCount(), 1);
  h.advance(60_000);
  await h.tick();
  await h.tick();
  assert.equal(branches.mock.callCount(), 1);
  h.db.prepare('UPDATE assistant_quota_snapshots SET observed_at=?').run(h.now());
  await h.tick();
  assert.equal(branches.mock.callCount(), 2);
  h.advance(2 * 60_000);
  await h.tick();
  assert.equal(branches.mock.callCount(), 3);
  h.db.prepare('UPDATE assistant_quota_snapshots SET resets_at=?').run(h.now() + 60 * 60_000);
  h.advance(60_000);
  h.db.prepare('UPDATE assistant_quota_snapshots SET observed_at=?').run(h.now());
  await h.tick();
  assert.equal(branches.mock.callCount(), 4);
  h.advance(15 * 60_000 + 1);
  await h.tick();
  assert.equal(branches.mock.callCount(), 5);
  assert.equal(h.launchRow(result.decisionId).state, 'linked');
});
