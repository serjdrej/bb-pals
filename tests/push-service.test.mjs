import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushService } from '../push-service.ts';
import { writeInboxItem } from '../inbox-service.ts';
import { assistantId } from './fixtures.mjs';
import { flush, workFixture } from './server-fixture.mjs';

const owner = { assistantId };
async function setup(t, options) {
  const replies = {};
  const h = await workFixture(t, { rpcReplies: replies, ...options });
  let seq = 0, revision = 0;
  const service = pushService(h.bb, h.db, options?.observerOptions?.now);
  async function save(mode, patch = {}) {
    await h.rpc('pushSettingsSave', { assistantId, expectedRevision: revision++, mode, timezone: 'UTC',
      dailyLimit: 50, quietHours: null, ...patch });
  }
  function create(reason) {
    const key = String(++seq);
    const fields = { assistantId, key, title: 'Title', evidence: 'private evidence' };
    const { item } = writeInboxItem(h.db, reason === 'urgent' || reason === 'normal'
      ? { ...fields, source: 'watch', kind: 'event', importance: reason }
      : { ...fields, source: 'work', kind: 'work_result', workOutcome: reason, workThreadId: 'thr_' + key }, Date.now());
    return { itemId: item.id, revision: item.revision };
  }
  const receipt = ref => h.db.prepare('SELECT * FROM assistant_push_deliveries WHERE item_id=? AND item_revision=?').get(ref.itemId, ref.revision);
  const send = async reason => { const ref = create(reason); await service.evaluate([ref]); return receipt(ref); };
  function enqueue(ref) {
    h.db.prepare('INSERT INTO assistant_watch_push_queue(item_id,item_revision,created_at,updated_at) VALUES (?,?,?,?)')
      .run(ref.itemId, ref.revision, Date.now(), Date.now());
  }
  return { ...h, replies, service, create, save, receipt, send, enqueue };
}

test('mode and reason matrix, current open revision, archived assistant and lock-screen payload', async t => {
  const h = await setup(t);
  h.replies['push-notifications/threadNotifications.list'] = ({input}) => ({ threads: { [input.threadIds[0]]: { own: 'muted', ancestorCap: null } } });
  for (const mode of ['off','urgent_only','blocked_and_urgent']) {
    await h.save(mode);
    for (const reason of ['urgent','normal','blocked','needs_decision','failed','settled','done','needs_input']) {
      const r = await h.send(reason);
      const allowed = mode !== 'off' && (reason === 'urgent' || mode === 'blocked_and_urgent' && ['blocked','failed','needs_decision'].includes(reason));
      if (!allowed) { assert.equal(r, undefined, mode + '/' + reason); continue; }
      assert.equal(r.state, 'sent');
      assert.equal(r.reason, reason);
      const args = h.plugins.callRpc.mock.calls.at(-1).arguments[0];
      assert.equal(args.input.body, 'Title');
      assert.equal('threadId' in args.input, reason !== 'urgent');
      assert.ok(args.input.title.length <= 80 && args.signal instanceof AbortSignal);
    }
  }
  const old = h.create('urgent');
  h.db.prepare("UPDATE assistant_inbox_items SET status='resolved',revision=2 WHERE id=?").run(old.itemId);
  await h.service.evaluate([old, { ...old, revision: 2 }]);
  assert.equal(h.receipt(old), undefined);
  assert.equal(h.receipt({ ...old, revision: 2 }), undefined);
  h.root.archivedAt = 1;
  assert.equal((await h.send('urgent')).detail, 'archived');
});

test('a quiet-hours edit during the archive lookup suppresses the pending send', async t => {
  const h = await setup(t);
  await h.save('urgent_only');
  const root = Promise.withResolvers();
  h.threads.get.mock.mockImplementation(() => root.promise);
  const delivery = h.send('urgent');
  await flush();
  await h.save('urgent_only', { quietHours: { start: 0, end: 1439 } });
  root.resolve(h.root);
  assert.equal((await delivery).detail, 'changed');
  assert.ok(!h.plugins.callRpc.mock.calls.some(c => c.arguments[0].method === 'notifications.send'));
});

test('journal deduplicates after reload and recovery never resends interrupted deliveries', async t => {
  const h = await setup(t);
  await h.save('urgent_only');
  const ref = h.create('urgent');
  await Promise.all([h.service.evaluate([ref]), h.service.evaluate([ref])]);
  h.reload();
  await flush();
  const restarted = pushService(h.bb, h.db);
  await restarted.evaluate([ref]);
  assert.equal(h.plugins.callRpc.mock.calls.filter(c => c.arguments[0].method === 'notifications.send').length, 1);
  h.db.exec("UPDATE assistant_push_deliveries SET state='sending',updated_at=1");
  h.reload();
  assert.equal(h.receipt(ref).state, 'failed');
  assert.equal(h.receipt(ref).detail, 'interrupted');
  await restarted.evaluate([ref]);
  assert.equal(h.plugins.callRpc.mock.calls.filter(c => c.arguments[0].method === 'notifications.send').length, 1);
});

test('periodic reconciliation closes a delivery still within the grace period at reload', async t => {
  t.mock.timers.enable({ apis: ['Date','setInterval','setTimeout'], now: 1000000 });
  const h = await setup(t);
  await h.save('urgent_only');
  const ref = h.create('urgent');
  await h.service.evaluate([ref]);
  h.db.exec("UPDATE assistant_push_deliveries SET state='sending'");
  h.reload();
  await flush();
  assert.equal(h.receipt(ref).state, 'sending');
  t.mock.timers.tick(600000);
  await flush();
  assert.equal(h.receipt(ref).detail, 'interrupted');
  assert.equal(h.plugins.callRpc.mock.calls.filter(c => c.arguments[0].method === 'notifications.send').length, 1);
});

test('startup drains committed watcher items, rechecks revisions and quota, and closes an interrupted claim', async t => {
  const h = await setup(t);
  await h.save('urgent_only', { dailyLimit: 1 });
  const stale = h.create('urgent');
  h.db.prepare('UPDATE assistant_inbox_items SET revision=revision+1 WHERE id=?').run(stale.itemId);
  const interrupted = h.create('urgent');
  h.db.prepare(`INSERT INTO assistant_push_deliveries(item_id,item_revision,assistant_id,reason,state,local_day,created_at,updated_at)
    VALUES (?,?,?,'urgent','sending','2026-08-01',?,?)`).run(
      interrupted.itemId, interrupted.revision, assistantId, Date.now(), Date.now());
  const current = h.create('urgent'), overLimit = h.create('urgent');
  for (const item of [interrupted, stale, current, overLimit]) h.enqueue(item);
  h.reload();
  await flush();
  assert.equal(h.receipt(interrupted).detail, 'interrupted');
  assert.equal(h.receipt(stale), undefined);
  assert.equal(h.receipt(current).state, 'sent');
  assert.equal(h.receipt(overLimit).detail, 'daily_limit');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_watch_push_queue').get().n, 0);
  h.reload();
  await flush();
  assert.equal(h.plugins.callRpc.mock.calls.filter(c => c.arguments[0].method === 'notifications.send').length, 1);
});

test('watcher queue applies current off and quiet-hour settings when recovering a commit', async t => {
  const fixed = Date.parse('2026-08-01T12:00:00Z');
  const h = await setup(t, { observerOptions: { now: () => fixed } });
  const off = h.create('urgent');
  h.enqueue(off);
  h.reload();
  await flush();
  assert.equal(h.receipt(off), undefined);
  await h.save('urgent_only', { quietHours: { start: 600, end: 800 } });
  const quiet = h.create('urgent');
  h.enqueue(quiet);
  h.reload();
  await flush();
  assert.equal(h.receipt(quiet).detail, 'quiet_hours');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_watch_push_queue').get().n, 0);
  assert.ok(!h.plugins.callRpc.mock.calls.some(c => c.arguments[0].method === 'notifications.send'));
});

test('quiet hours use local wall time across midnight, spring gap and repeated autumn hour', async t => {
  let clock = 0;
  const h = await setup(t, { observerOptions: { now: () => clock } });
  await h.save('urgent_only', { timezone: 'America/New_York', quietHours: { start: 1320, end: 420 } });
  for (const [iso, day, quiet] of [
    ['2026-03-08T02:59Z','2026-03-07',false], ['2026-03-08T03:00Z','2026-03-07',true],
    ['2026-03-08T06:59Z','2026-03-08',true], ['2026-03-08T07:00Z','2026-03-08',true],
    ['2026-03-08T11:00Z','2026-03-08',false], ['2026-11-01T05:30Z','2026-11-01',true],
    ['2026-11-01T06:30Z','2026-11-01',true], ['2026-11-01T12:00Z','2026-11-01',false],
  ]) {
    clock = Date.parse(iso);
    const row = await h.send('urgent');
    assert.equal(row.local_day, day);
    assert.equal(row.detail, quiet ? 'quiet_hours' : null);
  }
});

test('daily limit serializes concurrent sends, resets at local midnight, excludes manual tests', async t => {
  let clock = Date.parse('2026-03-08T04:59:00Z');
  const h = await setup(t, { observerOptions: { now: () => clock } });
  await h.save('urgent_only', { dailyLimit: 1, timezone: 'America/New_York' });
  const attempts = await Promise.all([h.send('urgent'), h.send('urgent')]);
  assert.deepEqual(attempts.map(r => r.detail), [null,'daily_limit']);
  const prefs = () => h.rpc('pushSettingsGet', owner);
  assert.equal((await prefs()).sentToday, 1);
  h.replies['push-notifications/notifications.send'] = () => ({ ok: true, channels: ['desktop','mobile'] });
  assert.deepEqual(await h.rpc('pushTest', owner), { channels: ['desktop','mobile'] });
  assert.equal((await h.call('pushTest', owner)).code, 'LIMIT_REACHED');
  assert.equal((await prefs()).recent.length, 2);
  clock += 60000;
  assert.equal((await prefs()).sentToday, 0);
  await h.rpc('pushTest', owner);
  assert.equal((await h.send('urgent')).state, 'sent');
  assert.equal((await prefs()).sentToday, 1);
  const input = { ...owner, expectedRevision: 0, mode: 'off', dailyLimit: 1, quietHours: null, timezone: 'UTC' };
  assert.equal((await h.call('pushSettingsSave', input)).code, 'CONFLICT');
  for (const patch of [{ timezone: 'wrong/zone' }, { quietHours: { start: 1, end: 1 } }])
    await assert.rejects(h.call('pushSettingsSave', { ...input, ...patch }));
});

test('empty channels, platform settings and external RPC failures are recorded without retries', async t => {
  const h = await setup(t);
  await h.save('blocked_and_urgent');
  const method = 'push-notifications/notifications.send';
  for (const [error, detail] of [[404,'plugin_missing'],[503,'plugin_disabled'],[500,'interrupted']]) {
    h.replies[method] = () => { throw { status: error }; };
    const row = await h.send('urgent');
    assert.equal(row.state, 'failed');
    assert.equal(row.detail, detail);
  }
  h.replies[method] = () => ({ ok: true, channels: [] });
  assert.equal((await h.send('urgent')).state, 'not_delivered');
  assert.equal((await h.send('failed')).detail, 'platform_notified');
  h.replies['push-notifications/threadNotifications.list'] = () => { throw { status: 503 }; };
  assert.equal((await h.send('failed')).state, 'not_delivered');
  h.replies['push-notifications/threadNotifications.list'] = ({ input }) => ({ threads: {
    [input.threadIds[0]]: { own: 'all', ancestorCap: 'muted' } } });
  assert.equal((await h.send('failed')).state, 'not_delivered');
});

test('pushStatus reports reached devices, open clients and absent, disabled or unreadable plugins', async t => {
  const h = await setup(t);
  const status = () => h.rpc('pushStatus', {});
  const base = await status();
  assert.equal(base.plugin, 'ready');
  assert.equal(base.reach, 'open_clients_only');
  assert.deepEqual(base.hints, ['register_mobile','clients_only']);
  const method = 'push-notifications/pushSubscriptions.list';
  h.replies[method] = () => ({ subscriptions: [{ id: 'device' }] });
  assert.equal((await status()).reach, 'mobile');
  h.plugins.getSettings.mock.mockImplementation(async () => ({ ok: true, values: {
    mobileEnabled: false, webEnabled: false, desktopEnabled: false, defaultLevel: 'input-only' } }));
  assert.equal((await status()).reach, 'none');
  assert.deepEqual((await status()).hints, ['mobile_disabled']);
  for (const [code, plugin] of [[500,'unavailable'],[503,'disabled'],[404,'missing']]) {
    h.replies[method] = () => { throw { status: code }; };
    const view = await status();
    assert.equal(view.plugin, plugin);
    assert.equal(view.channels.mobile.devices, null);
  }
  delete h.replies[method];
  h.plugins.getSettings.mock.mockImplementation(async () => { throw Error(); });
  assert.equal((await status()).plugin, 'disabled');
});

test('root upsert and report trigger delivery after commit; resolve/reopen and exact replay send nothing', async t => {
  const h = await setup(t);
  await h.save('blocked_and_urgent');
  const args = { key: 'event', title: 'urgent', evidence: 'private', importance: 'urgent' };
  h.invalidate.mock.resetCalls();
  const ref = await h.invokeTool('bb_assistants_inbox_upsert', args, h.root);
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention')));
  await h.invokeTool('bb_assistants_inbox_upsert', args, h.root);
  await h.rpc('inboxSetState', { itemId: ref.itemId, expectedRevision: 0, action: 'resolve' });
  await h.rpc('inboxSetState', { itemId: ref.itemId, expectedRevision: 1, action: 'reopen' });
  h.invalidate.mock.resetCalls();
  await h.report({ status: 'blocked', summary: 'secret report body' });
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('attention')));
  await flush();
  const deliveries = (await h.rpc('pushSettingsGet', owner)).recent;
  assert.deepEqual(deliveries.map(r => r.reason).sort(), ['blocked','urgent']);
  const calls = h.plugins.callRpc.mock.calls.map(c => c.arguments[0]).filter(c => c.method === 'notifications.send');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.threadId, h.thread.id);
  assert.notEqual(calls[1].input.body, 'secret report body');
});
