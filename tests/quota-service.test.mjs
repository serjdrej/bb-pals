import assert from 'node:assert/strict';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { autonomyToolNames as tools } from '../work-roles.ts';
import { autonomyFixture } from './server-fixture.mjs';

const list = 'provider-usage.v1.listResources';
const get = 'provider-usage.v1.getResource';
const codex = 'provider-codex';
const agy = 'bb-antigravity-usage-agy';
const resource = (id, providerId, hostId) => ({ id, label: 'Private account label', accountKey: 'account-key', providerId,
  scope: hostId ? { kind: 'host', hostId, hostName: 'Private hostname' } : { kind: 'shared' } });
const window = (kind, usedPercent, resetsAt = null) => ({ kind, usedPercent, resetsAt, label: 'Private window label' });
const timestamp = ms => new Date(ms).toISOString();

function usageFixture(h, sources, getUsage) {
  let concurrent = 0, peak = 0;
  const calls = [];
  h.plugins.experimental_discoverRpc.mock.mockImplementation(async ({ method, signal }) => {
    assert.equal(method, list);
    assert.ok(signal instanceof AbortSignal);
    return Object.keys(sources).map(pluginId => ({ pluginId, method }));
  });
  for (const [pluginId, resources] of Object.entries(sources)) {
    for (const method of [list, get]) h.rpcReplies[pluginId + '/' + method] = async ({ input, signal }) => {
      calls.push({ pluginId, method, input, signal });
      assert.ok(signal instanceof AbortSignal && !signal.aborted);
      peak = Math.max(peak, ++concurrent);
      try {
        await yieldTurn();
        if (method === list) {
          assert.deepEqual(input, {});
          return { resources };
        }
        return getUsage(pluginId, input.resourceId);
      } finally { concurrent--; }
    };
  }
  return { calls, peak: () => peak };
}

const observed = (at, windows) => ({ accountKey: 'private-account-key', observedAt: at,
  usage: { status: 'ok', accountEmail: 'quota@example.test', planLabel: 'private plan', windows } });

test('quota discovers providers, namespaces source resource IDs, and caps the total parallelism at three', async t => {
  const h = await autonomyFixture(t);
  const at = h.now();
  const sources = {
    [codex]: [resource('same-id', 'codex', 'host_test'), resource('other', 'codex', 'host_other'),
      resource('unmeasured', 'codex', 'host_unavailable')],
    [agy]: [resource('same-id', 'acp-antigravity-lm', 'host_test'), resource('shared', 'acp-antigravity-acp'),
      resource('failed', 'acp-antigravity-failed')],
  };
  const fixture = usageFixture(h, sources, (pluginId, id) => {
    if (id === 'failed') throw Error('private provider error');
    if (id === 'unmeasured') return { accountKey: null, observedAt: null, usage: { status: 'unauthenticated' } };
    return observed(at, [window('five-hour', 61, timestamp(at + 30_000)), window('weekly', pluginId === agy ? 127 : 74, timestamp(at + 60_000)),
      window('daily', 44, 'invalid'), window('custom', 6, timestamp(at + 20_000)), window('unrecognized', 200)]);
  });
  assert.deepEqual(await h.rpc('quotaList', {}), { items: [] });
  assert.equal(fixture.calls.length, 0);
  const cached = await h.schedules.get('quota-tick')();
  assert.equal(cached, undefined);
  assert.ok(fixture.calls.filter(call => call.method === get).every(call => call.input.refresh === false));
  const [first, second] = await Promise.all([h.rpc('quotaList', { refresh: true }), h.rpc('quotaList', { refresh: true })]);
  assert.deepEqual(first, second);
  assert.equal(fixture.peak(), 3);
  assert.equal(new Set(fixture.calls.map(call => call.signal)).size, fixture.calls.length);
  assert.equal(fixture.calls.filter(call => call.method === get && call.input.refresh === true).length, 6);
  assert.equal(first.items.length, 6);
  assert.equal(new Set(first.items.map(row => row.resourceId)).size, 6);
  const local = first.items.find(row => row.providerId === 'codex' && row.hostId === 'host_test');
  assert.deepEqual([local.status, local.remainingPct, local.resetsAt, local.observedAt, local.fetchedAt],
    ['ok', 26, at + 20_000, at, at]);
  assert.equal(first.items.find(row => row.providerId === 'acp-antigravity-lm').remainingPct, 0);
  assert.equal(first.items.find(row => row.providerId === 'acp-antigravity-acp').hostId, null);
  assert.equal(first.items.find(row => row.providerId === 'acp-antigravity-failed').status, 'error');
  assert.equal(first.items.find(row => row.hostId === 'host_unavailable').status, 'unauthenticated');
  assert.doesNotMatch(JSON.stringify(first), /private|quota@example|same-id/i);
  const { raw_json } = h.db.prepare('SELECT raw_json FROM assistant_quota_snapshots WHERE resource_id=?').get(local.resourceId);
  assert.deepEqual(JSON.parse(raw_json).map(item => item.kind), ['five-hour', 'weekly', 'daily', 'custom']);
});

test('admission uses the exact provider and fresh host/shared scope and allows stale or failed cache with a journal entry', async t => {
  const h = await autonomyFixture(t, { maxParallel: 10 });
  const sources = { [codex]: [resource('exact', 'codex', 'host_test'), resource('shared', 'codex'),
    resource('other-host', 'codex', 'host_other'), resource('other-provider', 'codex-other', 'host_test')] };
  const at = h.now();
  let failure = false;
  const fixture = usageFixture(h, sources, (_pluginId, id) => {
    if (id === 'exact' && failure) return { accountKey: null, observedAt: h.now(), usage: { status: 'error' } };
    return observed(at, [window('weekly', id === 'exact' ? 92 : id === 'shared' ? 20 : 100, timestamp(at + 60 * 60_000))]);
  });
  await h.rpc('quotaList', { refresh: true });
  const reads = fixture.calls.length;
  const deferred = await h.invokeTool(tools.launch, { ...h.task, key: 'low-quota' });
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.deferredUntil, at + 60 * 60_000);
  assert.equal(fixture.calls.length, reads);
  assert.equal((await h.rpc('decisionGet', { decisionId: deferred.decisionId })).policy, 'quota');

  failure = true;
  await h.rpc('quotaList', { refresh: true });
  const shared = await h.invokeTool(tools.launch, { ...h.task, key: 'shared-quota' });
  assert.equal(shared.status, 'launched');
  assert.equal((await h.rpc('decisionGet', { decisionId: shared.decisionId })).policy, 'admission');
  h.advance(15 * 60_000 + 1);
  const cached = (await h.rpc('quotaList', {})).items.find(row => row.hostId === null);
  assert.deepEqual([cached.status, cached.observedAt, cached.remainingPct], ['unknown', at, null]);
  const allowed = await h.invokeTool(tools.launch, { ...h.task, key: 'stale-quota' });
  assert.equal(allowed.status, 'launched');
  assert.equal((await h.rpc('decisionGet', { decisionId: allowed.decisionId })).policy, 'quota_unknown');
  await h.tick();
  assert.equal(h.launchRow(deferred.decisionId).state, 'linked');
  assert.equal((await h.rpc('decisionGet', { decisionId: deferred.decisionId })).policy, 'quota_unknown');
});
